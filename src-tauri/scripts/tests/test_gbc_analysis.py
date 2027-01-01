import json
import sys
import unittest
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import httpx
from gbc_worker import AnalysisReplies, BatchStages, analyze_graph, api_error, classify_vlm_response
from kohakugbc.engines.vlm.api import ChatAdapter
from kohakugbc.nodes.specs import parse
from kohakugbc.nodes.root import image_root
from kohakugbc.graph import to_text


class AnalysisTests(unittest.TestCase):
    def setUp(self):
        self.options = dict(max_tokens=-1, max_requests=3, image_detail='original')
        self.adapter = ChatAdapter('openai', 'test-model', flavour='openai', structured='prompt')
        self.guard = AnalysisReplies(self.adapter, self.options)
        self.inputs = {'request': dict(key='image-a', schema='image.json', system=None,
            query='Describe the image', images=[], temperature=.1, max_tokens=1024)}

    def response(self, text, **extra):
        prepared = self.guard.prepare(self.inputs, 'http')
        return httpx.Response(200, request=httpx.Request('POST', 'https://example.invalid/v1/chat/completions', headers=prepared.headers),
            json={'choices': [{'message': {'content': text}, **extra}]})

    def test_upstream_unstructured_reply_reproduces_empty_graph(self):
        reply = 'A blue cup is sitting on a desk.'
        self.assertEqual(parse.image(reply)['descs'], [])
        root = image_root({'key':'test'}, reply)
        self.assertIsNone(to_text([root], 'test.png', [16,16])[0])
        with self.assertRaisesRegex(ValueError, 'JSON 格式'):
            self.guard.decode(self.response(reply), 'http')

    def test_unlimited_tokens_does_not_inherit_query_cap(self):
        self.assertNotIn('max_tokens', self.guard.prepare(self.inputs, 'http').json)
        adapter = ChatAdapter('openai', 'test-model', flavour='openai', sampling={'max_tokens':2048}, structured='prompt')
        guard = AnalysisReplies(adapter, {**self.options, 'max_tokens':2048})
        self.assertEqual(guard.prepare(self.inputs, 'http').json['max_tokens'], 2048)

    def test_empty_truncated_and_missing_description_replies(self):
        for body, extra, reason in [(None, {}, '正文为空'), ('{', {'finish_reason':'length'}, '截断'),
                (json.dumps({'detailed_caption':'','concise_caption':'','elements':[]}), {}, '整图描述')]:
            self.guard.reset()
            with self.subTest(body=body), self.assertRaisesRegex(ValueError, reason):
                self.guard.decode(self.response(body, **extra), 'http')

    def test_valid_reply_is_not_rewritten(self):
        reply = json.dumps({'detailed_caption':'A blue cup.', 'concise_caption':'A cup.', 'elements':[]})
        self.assertEqual(self.guard.decode(self.response(reply), 'http'), reply)

    def test_budget_is_per_image_and_includes_retries(self):
        for _ in range(2):
            self.guard.reset()
            for _ in range(3):
                self.guard.prepare(self.inputs, 'http')
            with self.assertRaisesRegex(ValueError, '请求上限'):
                self.guard.prepare(self.inputs, 'http')

    def test_invalid_response_retries_then_produces_real_graph(self):
        from types import SimpleNamespace
        from unittest.mock import Mock
        good = json.dumps({'detailed_caption':'A blue cup.', 'concise_caption':'A cup.', 'elements':[]})
        answers = iter(['plain prose without JSON', good, good])
        def run(sources, sink):
            try:
                text = self.guard.decode(self.response(next(answers)), 'http')
                graph, stats = to_text([image_root({'key':'test'}, text)], 'test.png', [16,16])
                sink.write(SimpleNamespace(ok=True, outputs={'graph':graph, 'stats':stats}))
            except ValueError as error:
                sink.write(SimpleNamespace(ok=False, failure=str(error)))
        machine = Mock(run=Mock(side_effect=run))
        with patch('gbc_worker.emit') as emit:
            result = analyze_graph(machine, object(), self.guard, 'test.png')
            self.assertTrue(result['vertices'])
            self.assertEqual(machine.run.call_count, 2)
            self.assertEqual(self.guard.count, 2)
            self.assertEqual(emit.call_count, 1)
            analyze_graph(machine, object(), self.guard, 'next.png')
            self.assertEqual(self.guard.count, 1)

    def test_invalid_response_stops_after_one_retry(self):
        from types import SimpleNamespace
        from unittest.mock import Mock
        def run(sources, sink):
            try:
                self.guard.decode(self.response(''), 'http')
            except ValueError as error:
                sink.write(SimpleNamespace(ok=False, failure=str(error)))
        machine = Mock(run=Mock(side_effect=run))
        with patch('gbc_worker.emit'), self.assertRaisesRegex(ValueError, '正文为空'):
            analyze_graph(machine, object(), self.guard, 'test.png')
        self.assertEqual(machine.run.call_count, 2)

    def test_stage_messages_are_once_per_batch(self):
        with patch('gbc_worker.emit') as emit:
            stages = BatchStages()
            for _ in range(3):
                stages.log('正在分析全图、区域和对象关系')
                stages.log('正在整理描述与导出内容')
            self.assertEqual(emit.call_count, 2)
            BatchStages().log('正在分析全图、区域和对象关系')
            self.assertEqual(emit.call_count, 3)

    def test_error_summary_keeps_request_id_and_engine_backoff(self):
        from togeari.core.contracts.results import UnitError
        for status in (429, 503):
            response = httpx.Response(status, request=httpx.Request('POST', 'http://localhost/v1'),
                headers={'Retry-After':'7', 'X-Oneapi-Request-Id':'req-service'},
                json={'error':{'message':'模型服务暂时不可用'}})
            result = classify_vlm_response(response)
            self.assertIsInstance(result, UnitError)
            self.assertEqual(result.retry_after, 7)
            self.assertRegex(str(result.error), f'{status}.*模型服务暂时不可用.*req-service')

    def test_error_summary_does_not_echo_images_or_credentials(self):
        request = httpx.Request('POST', 'http://localhost/v1?key=private',
                                headers={'Authorization':'Bearer fixture-key'})
        for msg in ('invalid fixture-key', 'Authorization: Bearer private', 'Prompt：private',
                    'api_key is private', 'data:image/png;base64,private', '<html>private</html>'):
            error = api_error(httpx.Response(400, request=request,
                extensions={'reason_phrase': b'private'},
                json={'error':{'message':msg, 'code':'invalid_request'}, 'request_id':'req-1'}))
            self.assertRegex(error, '400 Bad Request.*invalid_request.*req-1')
            self.assertNotRegex(error, 'private|fixture-key|图像细节')
        validation = "27 validation errors:\nrole error\n" + "A" * 131072 + (
            "\n'loc': ('body', 'image_url', 'detail') (request id: req-2)")
        error = api_error(httpx.Response(400, request=request, json={'error':{'message':validation}}))
        self.assertRegex(error, '400.*image_url.detail.*high.*req-2')
        self.assertLess(len(error), 150)
        self.assertNotIn('role', error)
        extra = {'detail': [{'type':'extra_forbidden', 'loc':['body','image_url','detail'], 'input':'private'}]}
        error = api_error(httpx.Response(422, request=request, json=extra))
        self.assertRegex(error, '422.*image_url.detail.*不指定')
        self.assertNotRegex(error, 'high|private')

if __name__ == '__main__':
    unittest.main()
