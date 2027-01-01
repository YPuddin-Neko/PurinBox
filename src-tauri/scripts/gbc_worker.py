"""KohakuGBC subprocess; stdout carries JSON protocol only."""
import contextlib
import io
import json
import os
import re
import sys
import tempfile
import threading
import queue
from http.client import responses as http_reasons
from pathlib import Path

from gbc_export import graph_document, layout_document, layout_from_graph

WIRE = sys.stdout
WIRE_LOCK = threading.Lock()

def emit(**value):
    with WIRE_LOCK:
        WIRE.write(json.dumps(value, ensure_ascii=False) + '\n')
        WIRE.flush()


class Capture:
    def __init__(self):
        self.record = None
    def write(self, record):
        self.record = record
    def close(self):
        pass


def vlm_timeout_sec(options, *, for_httpx=False):
    raw = options.get('request_timeout_sec')
    if raw is None:
        return 600.0
    sec = int(raw)
    if sec <= 0:
        return None if for_httpx else 86400.0
    return float(sec)


def make_config(options):
    endpoint = options['api_endpoint'].rstrip('/')
    for suffix in ('/chat/completions', '/responses'):
        endpoint = endpoint.removesuffix(suffix)
    endpoint_spec = {'base_url': endpoint, 'max_inflight': options['concurrency'],
                     'headers': {'Authorization': 'Bearer ' + options['api_key']}}
    if options['request_interval_ms'] > 0:
        endpoint_spec['rate'] = [1000 / options['request_interval_ms'], 1]
    sampling = {'temperature': options['temperature']}
    if options['max_tokens'] > 0:
        sampling['max_tokens'] = options['max_tokens']
    if options['top_p'] > 0:
        sampling['top_p'] = options['top_p']
    device = 'cuda:0' if options['device'] == 'cuda' else options['device']
    detect = {'entry': 'torch', 'model': options['detector_path'], 'devices': [device]}
    if not options.get('gpu_accel'):
        detect['dtype'] = 'float32'
    vlm = {'entry': 'api', 'protocol': 'openai', 'flavour': 'openai',
           'structured': 'prompt', 'model': options['model_name'],
           'sampling': sampling, 'endpoints': [endpoint_spec]}
    if options.get('request_timeout_sec') is not None:
        vlm['timeout_s'] = vlm_timeout_sec(options)
    return {
        'engines': {
            'vlm': vlm,
            'detect': detect,
            'embed': {'entry': 'torch', 'model': options['embedder_path'],
                      'devices': [device], 'dtype': 'float32'},
        },
        'controls': {'min_nodes': 1, 'max_nodes': options['max_nodes'],
                     'max_depth': options['max_depth'], 'max_rounds': options['max_depth'] + 1,
                     'max_side': options['image_size'], 'relational': 'both'},
        'machine': {'max_jobs': 1, 'vlm_waiting': options['concurrency']},
    }


def clean_json(text):
    text = text.strip()
    if text.startswith('```'):
        text = text.split('\n', 1)[1].rsplit('```', 1)[0].strip()
    return json.loads(text)


def api_error(response):
    """只保留简短的错误原因和请求 ID，校验错误的 input 可能包含整张图片。"""
    try:
        data = response.json()
    except ValueError:
        data = response.text[:256]
    root = data if isinstance(data, dict) else {}
    error = root.get('error', data)
    fields = error if isinstance(error, dict) else {}
    detail = fields.get('detail')
    message = fields.get('message') or detail or error
    message = message if isinstance(message, str) else ''
    suffix = re.search(r'\(request id:\s*([\w.-]{1,96})\)\s*$', message, re.I | re.ASCII)
    if suffix:
        message = message[:suffix.start()].rstrip()
    key = response.request.headers.get('Authorization', '').removeprefix('Bearer ')
    ids = [response.headers.get(h) for h in (
        'new-api-request-id', 'x-new-api-request-id', 'x-oneapi-request-id', 'x-request-id')]
    ids.extend((root.get('request_id'), fields.get('request_id'), suffix and suffix[1]))
    request_id = next((v for v in ids if isinstance(v, str) and re.fullmatch(r'[\w.-]{1,96}', v, re.ASCII)
                       and not v.lower().startswith('sk-') and not (key and key in v)), None)

    def safe_text(value):
        if not isinstance(value, str):
            return ''
        line = value[:256].partition('\n')[0].strip()
        if len(line) > 180 or not line.isprintable() or (key and key in line):
            return ''
        if re.search(r'[{}<>\[\]?=]|[a-z0-9+/_-]{64}|://|data:|base64|bearer|authorization|sk-|'
                     r'api[ _-]?key|password|secret|token:|prompt|input:|content:|messages:|request body|提示词|密钥',
                     line, re.I):
            return ''
        return line

    # 联合类型报错的前几项常常只描述其他分支，例如 role、content。
    errors = detail if isinstance(detail, list) else ()
    field_error = next((item for item in errors if isinstance(item, dict)
                        and isinstance(item.get('loc'), list)
                        and item['loc'][-2:] == ['image_url', 'detail']), {})
    bad_detail = (field_error or str(fields.get('param', '')).endswith('image_url.detail')
                  or 'image_url.detail' in message or "'image_url', 'detail'" in message)
    if response.status_code in (400, 422) and bad_detail:
        unknown = (field_error.get('type') == 'extra_forbidden' or fields.get('code') == 'unknown_parameter'
                   or message[:7].lower() == 'unknown' or 'extra_forbidden' in message)
        choice = '“不指定”' if unknown else '“高（high）”或“不指定”'
        reason = f'图像细节（image_url.detail）不受支持，请选择{choice}'
    elif 'validation error' in message or isinstance(detail, list):
        reason = '请求参数校验失败'
    else:
        reason = safe_text(message) or safe_text(fields.get('code')) or '服务端未返回可显示的错误说明'
    status = f"{response.status_code} {http_reasons.get(response.status_code, '')}".rstrip()
    summary = f'API 错误 ({status}): {reason}'
    return summary + (f' · 请求 ID {request_id}' if request_id else '')


def classify_vlm_response(outcome):
    from dataclasses import replace
    from togeari.engines.web import default_classify

    result = default_classify(outcome)
    if result is not None and not isinstance(outcome, BaseException):
        # 在解码前截取错误，保留引擎对 429、503 的退避策略。
        return replace(result, error=ValueError(api_error(outcome)))
    return result


def render(graph, image, options):
    import base64
    graph_document(graph)
    kind = options['content_type']
    if kind == 'gbc':
        return json.dumps(graph, ensure_ascii=False, indent=2)
    import httpx
    w, h = image.size
    if kind == 'moss_layout':
        draft = layout_from_graph(graph, w, h)
        width, height = draft['width'], draft['height']
        contract = 'Return only the supplied MOSS Layout JSON draft. Keep all boxes, item order, canvas dimensions and coordinate fields unchanged. Classify each item as object, character, or text using the image. For a text item, add a text field with the exact visible characters; never invent unreadable text. You may improve captions without repeating them. No extra fields. Draft: ' + json.dumps(draft, ensure_ascii=False)
    else:
        contract = 'Write a coherent natural-language caption. Start with the scene, organize details by object, then relationships. Remove repeated descriptions. Do not output tags or JSON. ' + options.get('caption_prompt', '')
    buffer = io.BytesIO()
    preview = image.copy()
    preview.thumbnail((options['image_size'], options['image_size']))
    preview.save(buffer, format='PNG')
    endpoint = make_config(options)['engines']['vlm']['endpoints'][0]['base_url']
    request = {'model': options['model_name'], 'temperature': options['temperature'],
               'messages': [{'role':'system', 'content':contract},
                            {'role':'user', 'content':[{'type':'text','text':json.dumps(graph, ensure_ascii=False)},
                             {'type':'image_url','image_url':{'url':'data:image/png;base64,' + base64.b64encode(buffer.getvalue()).decode()}}]}]}
    if options.get('image_detail'):
        request['messages'][1]['content'][1]['image_url']['detail'] = options['image_detail']
    if options['max_tokens'] > 0:
        request['max_tokens'] = options['max_tokens']
    if options['top_p'] > 0:
        request['top_p'] = options['top_p']
    import time
    if options['request_interval_ms'] > 0:
        time.sleep(options['request_interval_ms'] / 1000)
    response = httpx.post(endpoint + '/chat/completions', headers={'Authorization':'Bearer ' + options['api_key']}, json=request, timeout=vlm_timeout_sec(options, for_httpx=True))
    if not response.is_success:
        raise ValueError(api_error(response))
    text = response.json()['choices'][0]['message']['content'].strip()
    if not text:
        raise ValueError('描述结果为空')
    if kind == 'moss_layout':
        value = layout_document(clean_json(text))
        if (value['width'], value['height']) != (width, height):
            raise ValueError('Layout 画布与图片比例不符')
        if [item['bbox'] for item in value['items']] != [item['bbox'] for item in draft['items']]:
            raise ValueError('Layout 区域框与检测结果不一致')
        return json.dumps(value, ensure_ascii=False, indent=2)
    return json.dumps({'nl':text}, ensure_ascii=False, indent=2) if options['output_format'] == 'json' else text


def parse_graph_result(record):
    if record is None:
        raise ValueError('GBC 未返回图分析结果')
    if not record.ok:
        failure = record.failure
        if isinstance(failure, dict) and failure.get('message'):
            raise ValueError(failure['message'])
        raise ValueError(str(failure))
    raw = record.outputs.get('graph')
    if raw is None or (isinstance(raw, str) and not raw.strip()):
        raise ValueError('GBC 未生成有效的图分析结果，无法细化这张图片')
    return graph_document(json.loads(raw))


class AnalysisReplies:
    def __init__(self, adapter, options, failures=None):
        self.failures = failures if failures is not None else []
        self.options = options
        self.prepare_original = adapter.prepare
        self.decode_original = adapter.decode
        self.count = 0
        self.invalid_reply = ''
        self.schemas = {}

    def reset(self):
        self.count = 0
        self.invalid_reply = ''
        self.schemas.clear()
        self.failures.clear()

    def prepare(self, inputs, protocol):
        self.count += 1
        if self.count > self.options['max_requests']:
            raise ValueError('已达到单图请求上限')
        prepared = self.prepare_original(inputs, protocol)
        self.schemas[prepared.headers['X-GBC-Request']] = inputs['request'].get('schema')
        # A negative limit means no cap, including the upstream query defaults.
        if self.options['max_tokens'] <= 0:
            prepared.json.pop('max_tokens', None)
        if self.options.get('image_detail'):
            for message in prepared.json.get('messages', []):
                if isinstance(message.get('content'), list):
                    for part in message['content']:
                        if part.get('type') == 'image_url':
                            part['image_url']['detail'] = self.options['image_detail']
        return prepared

    def decode(self, raw, protocol):
        from kohakugbc.nodes.specs import chat, parse
        raw.raise_for_status()
        data = raw.json()
        choice = (data.get('choices') or [{}])[0]
        message = choice.get('message') or {}
        if message.get('refusal') or choice.get('finish_reason') == 'content_filter':
            raise ValueError('模型拒绝了本次图像分析请求')
        text = self.decode_original(raw, protocol)
        reason = ''
        if choice.get('finish_reason') == 'length':
            reason = '模型分析回复达到 Tokens 上限，内容被截断'
        elif not isinstance(text, str) or not text.strip():
            reason = '模型分析回复正文为空'
        else:
            schema_name = self.schemas.get(raw.request.headers.get('X-GBC-Request'))
            if schema_name and not parse.reply_ok(text, schema_name, chat.schema(schema_name)):
                reason = '模型分析回复不符合 GBC 所需的 JSON 格式'
            elif schema_name == 'image.json' and not any(desc[0].strip() for desc in parse.image(text)['descs']):
                reason = '模型分析回复缺少有效的整图描述'
        if reason:
            self.invalid_reply = reason
            raise ValueError(reason)
        return text


def local_model_config(config):
    from kohakugbc.engines import registry

    def local_entry(slot, label):
        def build(settings, shared):
            if slot == 'embed' and Path(settings['model']).name == 'all-MiniLM-L6-v2':
                settings = {**settings, 'impl': 'st'}
            # Warm on one runtime, then allow detection and embedding to run concurrently on the GPU.
            if settings['devices'] != ['cpu']:
                settings = {**settings, 'engine': {'schedule': 'priority_streams'}}
            result = registry.build_slot(slot, {**settings, 'entry': 'torch'}, shared)
            unit, = result.units  # The UI selects one device for both models.
            original_load = unit.model.load
            name = Path(settings['model']).name

            def load(device, dtype):
                emit(type='log', model_stage=True, message=f'正在加载{label} {name}（{device}）')
                return original_load(device, dtype)

            unit.model.load = load
            return result
        return build

    # The app already owns this worker. Keep Torch here so starting local
    # models needs neither a second Python interpreter nor a loopback handshake.
    slots = dict(config['engines'])
    for slot, label in [('detect', '检测模型'), ('embed', '嵌入模型')]:
        if slot in slots and slots[slot]['entry'] == 'torch':
            registry.entry(slot, 'purinbox_local')(local_entry(slot, label))
            slots[slot] = {**slots[slot], 'entry': 'purinbox_local'}
    return {**config, 'engines': slots}


def worker_thread_error(args):
    if args.thread.name.startswith('torch-'):
        emit(type='error', message=f'GBC 引擎线程失败：{args.exc_type.__name__}: {args.exc_value}')
        os._exit(1)
    threading.__excepthook__(args)


def configure_torch_runtime(config, gpu_accel=False):
    """Configure CUDA acceleration when enabled; otherwise stay on standard eager FP32."""
    engines = config.get('engines', {})
    uses_cuda = any(
        any(str(d).startswith('cuda') for d in (spec.get('devices') or []))
        for spec in engines.values()
        if isinstance(spec, dict)
    )
    if not uses_cuda:
        return
    import torch
    if gpu_accel:
        if hasattr(torch, 'set_float32_matmul_precision'):
            torch.set_float32_matmul_precision('high')
        if hasattr(torch.backends, 'cudnn') and hasattr(torch.backends.cudnn, 'allow_tf32'):
            torch.backends.cudnn.allow_tf32 = True
    try:
        from kohakugbc_models.kernels import registry as kernel_registry
        kernel_registry.load_backends()
        if not gpu_accel:
            for backend in ('triton', 'tilelang', 'compile'):
                kernel_registry.UNAVAILABLE.setdefault(backend, 'GBC GPU acceleration disabled')
        elif 'triton' in kernel_registry.UNAVAILABLE:
            kernel_registry.UNAVAILABLE.setdefault('compile', kernel_registry.UNAVAILABLE['triton'])
    except Exception:
        pass


def build_analysis_parts(config, strict=False, gpu_accel=False):
    emit(type='log', model_stage=True, message='正在启动 GBC 分析引擎')
    configure_torch_runtime(config, gpu_accel=gpu_accel)
    from kohakugbc.machine.build import build_parts
    from kohakugbc.nodes import registry
    config = local_model_config(config)
    failures = []

    def no_reply(err):
        # GBC deliberately turns failed requests into empty replies; retain their cause.
        message = err.get('message', err.get('kind', '请求失败')) if isinstance(err, dict) else str(err)
        if strict:
            raise ValueError(str(message))
        failures.append(str(message))
        return ''

    original = registry.NODES[:]
    try:
        registry.NODES[:] = [(no_reply if fn.__name__ == 'no_reply' else fn, outputs, flags)
                            for fn, outputs, flags in original]
        parts = build_parts(config)
        for unit in parts.slots['vlm'].units:
            unit.classify = classify_vlm_response
        emit(type='models_ready')
        return parts, failures
    finally:
        registry.NODES[:] = original


def analyze_graph(machine, source, replies, filename):
    replies.reset()
    for attempt in range(2):
        replies.invalid_reply = ''
        sink = Capture()
        machine.run([source], sink)
        try:
            return parse_graph_result(sink.record)
        except ValueError:
            if replies.invalid_reply and attempt == 0 and replies.count < replies.options['max_requests']:
                emit(type='log', message=f"{filename}：{replies.invalid_reply}，正在重试（1/1）")
                continue
            if replies.invalid_reply:
                raise ValueError(replies.invalid_reply)
            if replies.failures:
                raise ValueError('GBC 模型请求失败：' + replies.failures[-1])
            raise


def announce_engine_ready(machine):
    machine.inspect('signals').result(machine.start_timeout_s)
    emit(type='log', message='GBC 分析引擎已就绪')
    emit(type='ready', mode='analysis')


class BatchStages:
    def __init__(self):
        self.seen = set()

    def log(self, message):
        if message not in self.seen:
            self.seen.add(message)
            emit(type='log', message=message)


def valid_existing(path, options):
    try:
        text = path.read_text(encoding='utf-8')
        kind = options['content_type']
        if kind == 'gbc':
            graph_document(json.loads(text))
        elif kind == 'moss_layout':
            layout_document(json.loads(text))
        elif options['output_format'] == 'json':
            value = json.loads(text)
            if not isinstance(value, dict) or set(value) != {'nl'} or not isinstance(value['nl'], str) or not value['nl'].strip():
                return False
        elif not text.strip():
            return False
        return True
    except (OSError, ValueError, TypeError, KeyError):
        return False


def analysis_identity(path, options):
    stat = path.stat()
    return {'size': stat.st_size, 'mtime_ns': stat.st_mtime_ns,
            'revision': 'd90f360dbf561f63270522e44fa0e74ebed59c12',
            'settings': {key: options[key] for key in ('model_name', 'api_endpoint', 'temperature', 'top_p', 'max_tokens', 'detector_path', 'embedder_path', 'max_nodes', 'max_depth', 'image_size')}}


class ConcurrentReplies:
    """One per-image budget and reply validator, sharing the engine adapter."""
    def __init__(self, adapter, options):
        self.adapter = adapter
        self.options = options
        self.states = {}
        self.requests = {}
        self.lock = threading.RLock()

    def add(self, key):
        with self.lock:
            self.states[key] = AnalysisReplies(self.adapter, self.options)

    def remove(self, key):
        with self.lock:
            self.states.pop(key, None)
            self.requests = {k: v for k, v in self.requests.items() if v != key}

    def prepare(self, inputs, protocol):
        key = json.loads(inputs['request']['key'])['image']
        with self.lock:
            prepared = self.states[key].prepare(inputs, protocol)
            self.requests[prepared.headers['X-GBC-Request']] = key
            return prepared

    def decode(self, raw, protocol):
        with self.lock:
            key = self.requests[raw.request.headers['X-GBC-Request']]
            return self.states[key].decode(raw, protocol)


def parallel_main(options):
    from PIL import Image, ImageOps
    config = make_config(options)
    config['machine']['max_jobs'] = max(1, options['concurrency'])
    replies = None
    sources = queue.Queue()
    jobs = {}
    stages = BatchStages()
    stopping = threading.Event()
    with tempfile.TemporaryDirectory(prefix='purinbox-gbc-') as scratch, contextlib.ExitStack() as stack:
        def read_commands():
            for line in sys.stdin:
                request = json.loads(line)
                if request.get('cmd') == 'quit':
                    break
                key = str(request['id'])
                try:
                    path = Path(request['path'])
                    identity = analysis_identity(path, options)
                    with Image.open(path) as original:
                        image = ImageOps.exif_transpose(original).convert('RGB')
                    existing = path.with_suffix('.gbc.json')
                    if existing.is_file():
                        graph = graph_document(json.loads(existing.read_text(encoding='utf-8')))
                        if graph.get('img_size') and list(graph['img_size']) != list(image.size):
                            raise ValueError('已有 GBC 数据的图片尺寸不匹配')
                        emit(type='result', id=key, content=json.dumps(graph, ensure_ascii=False))
                        continue
                    if replies is None:
                        raise ValueError('已有 GBC 数据已移除，请重新运行')
                    working = Path(scratch) / f'{key}.png'
                    image.save(working)
                    source = SourceItem(key, {'image': {'path':str(working), 'key':key}, 'controls':config['controls']})
                    jobs[key] = {'path':path, 'identity':identity, 'size':list(image.size), 'source':source, 'attempt':0, 'working':working}
                    sources.put(source)
                except Exception as error:
                    emit(type='error', id=key, message=str(error))

        def feed_machine():
            try:
                read_commands()
            finally:
                stopping.set()
                sources.put(None)

        class Sink:
            def write(self, record):
                key = record.key
                job = jobs[key]
                try:
                    graph = parse_graph_result(record)
                    if analysis_identity(job['path'], options) != job['identity']:
                        raise ValueError('图片已发生变化，请重新运行')
                    graph['img_size'] = job['size']
                    graph['img_path'] = str(job['path'])
                    graph['_purinbox'] = job['identity']
                    emit(type='graph', id=key, graph=graph)
                    emit(type='result', id=key, content=json.dumps(graph, ensure_ascii=False))
                except Exception as error:
                    state = replies.states[key]
                    if state.invalid_reply and job['attempt'] == 0 and state.count < options['max_requests'] and not stopping.is_set():
                        job['attempt'] += 1
                        emit(type='log', message=f"{job['path'].name}：{state.invalid_reply}，正在重试（1/1）")
                        state.invalid_reply = ''
                        sources.put(job['source'])
                        return
                    emit(type='error', id=key, message=state.invalid_reply or str(error))
                replies.remove(key)
                job['working'].unlink(missing_ok=True)
                del jobs[key]

            def close(self):
                pass

        if options.get('cache_only'):
            emit(type='ready', mode='cached')
            read_commands()
            return
        # Start the command reader only after the local engines own their devices.
        parts, _ = build_analysis_parts(config, strict=True, gpu_accel=bool(options.get('gpu_accel')))
        from togeari import SourceItem
        adapter = parts.slots['vlm'].adapter
        # Keep the original bound methods; validators must not call the wrapper recursively.
        import copy
        replies = ConcurrentReplies(copy.copy(adapter), options)
        adapter.prepare, adapter.decode = replies.prepare, replies.decode
        machine = stack.enter_context(parts.machine)
        announce_engine_ready(machine)
        threading.Thread(target=feed_machine, daemon=True).start()

        def pending_sources():
            for source in iter(sources.get, None):
                if source.key not in replies.states:
                    replies.add(source.key)
                stages.log('正在分析全图、区域和对象关系')
                yield source

        machine.run(pending_sources(), Sink())


def main():
    threading.excepthook = worker_thread_error
    options = json.loads(sys.stdin.readline())
    os.environ['HF_HUB_OFFLINE'] = '1'
    os.environ['TRANSFORMERS_OFFLINE'] = '1'
    if options.get('parallel_analysis'):
        return parallel_main(options)
    from PIL import Image, ImageOps
    config = make_config(options)
    machine = None
    replies = None
    stages = BatchStages()
    with contextlib.ExitStack() as stack, tempfile.TemporaryDirectory(prefix='purinbox-gbc-') as scratch:
        cache_only = options.get('cache_only') and all(
            valid_existing(Path(path), options) for path in options.get('skip_outputs', [])
        )
        if not cache_only:
            for name in ('detector_path', 'embedder_path'):
                if not Path(options[name]).is_dir():
                    raise ValueError('请选择已下载的检测模型和嵌入模型目录')
            parts, failures = build_analysis_parts(config, gpu_accel=bool(options.get('gpu_accel')))
            from togeari import SourceItem
            adapter = parts.slots['vlm'].adapter
            replies = AnalysisReplies(adapter, options, failures)
            adapter.prepare, adapter.decode = replies.prepare, replies.decode
            machine = stack.enter_context(parts.machine)
            announce_engine_ready(machine)
        else:
            emit(type='ready', mode='cached')
        for line in sys.stdin:
            request = json.loads(line)
            if request.get('cmd') == 'quit':
                break
            try:
                existing = request.get('existing_path')
                if existing and valid_existing(Path(existing), options):
                    emit(type='skip')
                    continue
                path = Path(request['path'])
                identity = analysis_identity(path, options)
                with Image.open(path) as source:
                    image = ImageOps.exif_transpose(source).convert('RGB')
                graph = None
                existing_graph = path.with_suffix('.gbc.json')
                if existing_graph.is_file():
                    graph = graph_document(json.loads(existing_graph.read_text(encoding='utf-8')))
                    if graph.get('img_size') and list(graph['img_size']) != list(image.size):
                        raise ValueError('已有 GBC 数据的图片尺寸不匹配')
                if graph is None:
                    if machine is None:
                        raise ValueError('已有 GBC 数据或导出文件已更改，请重新运行')
                    working = str(Path(scratch) / 'image.png')
                    image.save(working)
                    stages.log('正在分析全图、区域和对象关系')
                    source = SourceItem(request['path'], {'image': {'path': working, 'key':request['path']}, 'controls': config['controls']})
                    graph = analyze_graph(machine, source, replies, path.name)
                    graph['img_size'] = list(image.size)
                    graph['img_path'] = str(path)
                    graph['_purinbox'] = identity
                    emit(type='graph', graph=graph)
                else:
                    stages.log('复用已有 GBC 原始图')
                stages.log('正在整理描述与导出内容')
                content = render(graph, image, options)
                if analysis_identity(path, options) != identity:
                    raise ValueError('图片已发生变化，请重新运行')
                emit(type='result', graph=graph, content=content)
            except Exception as error:
                emit(type='error', message=str(error))


if __name__ == '__main__':
    with contextlib.redirect_stdout(sys.stderr):
        try:
            main()
        except Exception as error:
            emit(type='error', message=str(error))
            sys.exit(1)
