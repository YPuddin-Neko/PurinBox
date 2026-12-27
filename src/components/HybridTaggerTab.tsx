import GbcAnalysisFields, { useGbcAnalysisLimits } from './GbcAnalysisFields';
import { useGbcOptions, type GbcModels } from '../hooks/useGbcOptions';
import { useState, useEffect, useRef } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { Clock, Hash, Save, Trash2, RotateCcw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { errorText, listen } from '../utils/tauriRuntime';
import { Modal } from './Modal';
import ProgressLog from './ProgressLog';
import ProcessButton from './ProcessButton';
import CustomSelect from './CustomSelect';
import NumberInput from './ui/NumberInput';
import TaggerModelSelect from './TaggerModelSelect';
import Checkbox from './Checkbox';
import Switch from './ui/Switch';
import DatasetPathPanel from './DatasetPathPanel';
import LlmApiPanel from './LlmApiPanel';
import LlmSamplingFields, { LLM_SAMPLING_DEFAULTS, type LlmSampling } from './LlmSamplingFields';
import { TaggerCategoryGrid, ThresholdSliders } from './TaggerControls';
import DeviceToggle from './ui/DeviceToggle';
import { isCancelMessage, useTaskQueue } from './TaskContext';
import { RunIdGate, isCancelledDone, resolveProgressMessage, textsOverlap, useTaskLog, type UnifiedProgressPayload } from '../hooks/useUnifiedTaskLogs';
import { notifyTaggerModelsChanged, useTaggerModels } from '../hooks/useTaggerModels';
import { usePythonEnvEvents } from '../hooks/usePythonEnvEvents';
import { useTaggerDownloadLog } from '../hooks/useTaggerDownloadLog';
import { useBatchRunStats } from '../hooks/useBatchRunStats';
import { settledTaskStatus } from '../hooks/useBatchTask';
import { useLlmApiConfig } from '../hooks/useLlmApiConfig';
import { TAG_OUTPUT_CHOICES, isTaggerCategory, tagOutputOptions, splitOutputFormat, toIntervalMs, type TagOutputChoice } from '../utils/taggerOptions';
import { initialSkipExisting, loadHybridSettings, saveHybridSettings, storedCount, storedNumber, storedTimeout } from '../utils/hybridSettings';
import {
  applyHybridPreset, hybridBuiltinPreset, hybridPromptKey, parseHybridPresets, selectHybridOutput,
  restoreHybridSelection, saveHybridPreset, type HybridPromptPreset, type HybridVlmValues,
} from '../utils/hybridPresets';
import { applyTriggerWord } from '../utils/llmPrompts';
import {
  IMAGE_DETAILS, REQUEST_TIMEOUT_SEC, SHORT_REPLY_THRESHOLD, buildTaggerOptions, isOneOf,
  type PrepareHybridTagsOptions, type ProcessResult, type TagRefineOptions,
} from '../api/commandOptions';

type Phase = '' | 'converting' | 'tagging' | 'refining';

const MAX_CONCURRENCY = 16;
const U32_MAX = 0xffffffff;

/** 各阶段的取消命令：准备和本地打标共用打标进程 */
const cancelCommandFor = (phase: Phase) => phase === 'refining' ? 'cancel_tag_refining' : 'force_cancel_tagging';

const TRIGGER_WORD_KEY = 'hybrid_trigger_word';
const CUSTOM_PRESETS_KEY = 'hybrid_prompt_presets';

const loadCustomPresets = (): HybridPromptPreset[] => {
  try {
    return parseHybridPresets(localStorage.getItem(CUSTOM_PRESETS_KEY));
  } catch { return []; }
};

const processResult = (value: unknown): Pick<ProcessResult, 'fail_count' | 'warning_count'> | null =>
  typeof value === 'object' && value !== null && typeof (value as ProcessResult).fail_count === 'number' ? value as ProcessResult : null;

export default function HybridTaggerTab({ gbcModels }: { gbcModels: GbcModels }) {
  const { t } = useTranslation();
  const [inputPath, setInputPath] = useState('');
  const [recursive, setRecursive] = useState(false);

  // 上次使用的设置整体从 localStorage 回填
  const savedRef = useRef<ReturnType<typeof loadHybridSettings> | undefined>(undefined);
  if (savedRef.current === undefined) savedRef.current = loadHybridSettings();
  const saved = savedRef.current;
  const sv = saved ?? {};
  const [editingPrompt, setEditingPrompt] = useState(false);
  const [promptDraft, setPromptDraft] = useState('');
  const [saveGraph, setSaveGraph] = useState(false);
  const [gbcEnabled, setGbcEnabled] = useState(sv.gbcEnabled ?? false);
  const [customPresets, setCustomPresets] = useState<HybridPromptPreset[]>(loadCustomPresets);
  const [restored] = useState(() => restoreHybridSelection(sv, customPresets));
  const initialFormat = restored.outputFormat;

  // ── 本地打标 ──
  const { models, selectedModel, setSelectedModel, genTh, setGenTh, charTh, setCharTh,
    enabled: enabledCats, setEnabled: setEnabledCats, cur, needsDownloadToken } = useTaggerModels({
    initialId: sv.modelId, general: sv.genTh ?? 0.35, character: sv.charTh,
    categories: sv.enabledCats?.filter(isTaggerCategory),
  });
  const [useGpu, setUseGpu] = useState(sv.useGpu ?? true);
  const [gbcLimits, setGbcLimits] = useGbcAnalysisLimits();
  const gbc = { ...useGbcOptions(useGpu, gbcModels.value), ...gbcLimits, save_graph: saveGraph };
  const [replaceUnderscore, setReplaceUnderscore] = useState(sv.replaceUnderscore ?? true);
  const [escapeParentheses, setEscapeParentheses] = useState(sv.escapeParentheses ?? false);
  const [preferExisting, setPreferExisting] = useState(sv.preferExisting ?? true);
  const [skipExisting, setSkipExisting] = useState(() => initialSkipExisting(saved));
  const changePreferExisting = (checked: boolean) => {
    setPreferExisting(checked);
    if (!checked) setSkipExisting(false);
  };

  // ── VLM 调优 ──
  const api = useLlmApiConfig({ initialModelName: sv.modelName });
  const [prompt, setPrompt] = useState(restored.prompt);
  const [presetId, setPresetId] = useState(restored.presetId);
  const editedPrompts = useRef(sv.editedPrompts ?? {});
  const [shortReplyThreshold, setShortReplyThreshold] = useState(() =>
    storedCount(sv.shortReplyThreshold, SHORT_REPLY_THRESHOLD.default, SHORT_REPLY_THRESHOLD.max));
  const [requestTimeoutSec, setRequestTimeoutSec] = useState(() =>
    storedTimeout(sv.requestTimeoutSec, REQUEST_TIMEOUT_SEC.default, REQUEST_TIMEOUT_SEC.max));
  const [showSaveModal, setShowSaveModal] = useState(false);
  const [newPresetName, setNewPresetName] = useState('');
  const [triggerWord, setTriggerWord] = useState(() => {
    try { return localStorage.getItem(TRIGGER_WORD_KEY) || ''; } catch { return ''; }
  });
  useEffect(() => {
    try { localStorage.setItem(TRIGGER_WORD_KEY, triggerWord); } catch { /* 配额满等，忽略 */ }
  }, [triggerWord]);
  const [sampling, setSampling] = useState<LlmSampling>(() => ({
    temperature: storedNumber(sv.temperature, 0.3),
    topP: storedNumber(sv.topP, LLM_SAMPLING_DEFAULTS.topP),
    imageSize: storedCount(sv.imageSize, LLM_SAMPLING_DEFAULTS.imageSize, U32_MAX),
    imageDetail: isOneOf(IMAGE_DETAILS, sv.imageDetail) ? sv.imageDetail : LLM_SAMPLING_DEFAULTS.imageDetail,
    concurrency: storedCount(sv.concurrency, LLM_SAMPLING_DEFAULTS.concurrency, MAX_CONCURRENCY),
    intervalSec: storedNumber(sv.intervalSec, LLM_SAMPLING_DEFAULTS.intervalSec),
  }));
  const [outputFormat, setOutputFormat] = useState<TagOutputChoice>(initialFormat);

  // ── 执行状态 ──
  const [processing, setProcessing] = useState(false);
  const [phase, setPhase] = useState<Phase>('');
  const phaseRef = useRef<Phase>('');
  // 用户点过取消：阶段之间就此停下，不再请求 LLM 改写标签文件
  const cancelRequestedRef = useRef(false);
  // 后端报告本轮已取消，及其「已取消: …」汇总（已写进日志）
  const cancelledRef = useRef<{ summary: string } | null>(null);
  // 当前阶段收到过 done 事件
  const phaseDoneRef = useRef(false);
  const taggerGate = useRef(new RunIdGate());
  const refineGate = useRef(new RunIdGate());
  const [pCur, setPCur] = useState(0);
  const [pTot, setPTot] = useState(0);
  const taskLogs = useTaskLog();
  const { logs, setLogs, appendProgressLog } = taskLogs;
  const runStats = useBatchRunStats();
  const [isDone, setIsDone] = useState(false);
  const [hasErr, setHasErr] = useState(false);
  const { addTask, updateTask } = useTaskQueue();

  // 设置变更即持久化，下次打开原样回填
  useEffect(() => {
    saveHybridSettings({
      modelId: selectedModel, genTh, charTh, useGpu,
      replaceUnderscore, escapeParentheses, preferExisting, skipExisting,
      enabledCats: [...enabledCats],
      modelName: api.modelName,
      temperature: String(sampling.temperature), topP: String(sampling.topP), imageSize: String(sampling.imageSize),
      shortReplyThreshold: String(shortReplyThreshold),
      requestTimeoutSec: String(requestTimeoutSec),
      imageDetail: sampling.imageDetail, concurrency: String(sampling.concurrency), intervalSec: String(sampling.intervalSec),
      outputFormat, presetId, prompt, gbcEnabled, editedPrompts: editedPrompts.current,
    });
  }, [selectedModel, genTh, charTh, useGpu, replaceUnderscore, escapeParentheses, preferExisting, skipExisting,
    enabledCats, api.modelName, sampling, outputFormat, shortReplyThreshold, requestTimeoutSec, presetId, prompt, gbcEnabled]);

  // 准备与本地打标走 tagger-progress，VLM 调优走 tag-refine-progress，统一进日志与进度条
  useEffect(() => {
    let active = true;
    const handler = (gate: RunIdGate, phases: Phase[]) => ({ payload: p }: { payload: UnifiedProgressPayload }) => {
      // 先过运行 ID：别处跑同一命令的轮次也要记下，下一阶段开始时才能把它们当旧轮丢弃
      if (!active || !gate.accept(p.run_id) || !phases.includes(phaseRef.current)) return;
      if (p.total > 0) { setPCur(p.current); setPTot(p.total); }
      if (p.status === 'error') setHasErr(true);
      if (p.status === 'done') phaseDoneRef.current = true;
      const message = resolveProgressMessage(p);
      if (isCancelledDone(p) || (p.status === 'done' && cancelRequestedRef.current && isCancelMessage(p.message))) {
        cancelledRef.current = { summary: message };
      }
      // 各阶段的 done 不是整条流程的终态，终态在 handleStart 收尾时落定
      updateTask('hybrid-tagger', { status: 'running', message, ...(p.total > 0 ? { current: p.current, total: p.total } : {}) });
      runStats.onEvent(p);
      if (p.status !== 'processing') appendProgressLog(p);
    };
    const l1 = listen<UnifiedProgressPayload>('tagger-progress', handler(taggerGate.current, ['converting', 'tagging']));
    const l2 = listen<UnifiedProgressPayload>('tag-refine-progress', handler(refineGate.current, ['refining']));
    return () => { active = false; void l1.then(off => off()); void l2.then(off => off()); };
  }, [appendProgressLog, updateTask, runStats.onEvent]);

  usePythonEnvEvents(processing, taskLogs);
  useTaggerDownloadLog(() => phaseRef.current === 'converting' || phaseRef.current === 'tagging', taskLogs);

  const isJson = outputFormat !== 'txt';
  const output = splitOutputFormat(outputFormat);
  const mossFormat = output.moss_format;

  // 内置预设随输出格式变化：完整调优在 txt 下只调标签（txt 没有 nl 字段），JSON 下兼补 nl；
  // 归类字段与仅补 nl 依赖 JSON 的字段结构，详细自然语言打标只用于 txt
  const builtin = (id: string, name: string): HybridPromptPreset => ({ ...hybridBuiltinPreset(id, outputFormat)!, name });
  const builtinPresets: HybridPromptPreset[] = [
    builtin('builtin_full', isJson ? t('hybridTagger.presetFull') : t('hybridTagger.presetTagsOnly')),
    ...(isJson ? [
      builtin('builtin_sort', t('hybridTagger.presetSortOnly')),
      builtin('builtin_nl', t('hybridTagger.presetNlOnly')),
    ] : []),
    ...(!isJson ? [builtin('builtin_caption', t('hybridTagger.presetDetailedCaption'))] : []),
    builtin('builtin_moss_caption', t('hybridTagger.presetMossCaption')),
    builtin('builtin_moss_layout', t('hybridTagger.presetMossLayout')),
  ];
  const allPresets = [...builtinPresets, ...customPresets];
  const isCustomPreset = customPresets.some(p => p.id === presetId);
  const activePreset = allPresets.find(p => p.id === presetId);
  const captionMode = !!activePreset?.captionMode;
  const preserveTags = !!activePreset?.preserveTags;
  const nlOnly = !!activePreset?.nlOnly;
  const supportsNaturalLanguage = captionMode || (isJson && !preserveTags);
  const refineWithGbc = gbcEnabled && supportsNaturalLanguage;
  const gbcLabel = mossFormat === 'moss_layout' ? t('gbc.enhanceLayout') : t('gbc.enhance');
  const canStart = !!inputPath && !!selectedModel && api.ready && enabledCats.size > 0;

  const vlmValues: HybridVlmValues = { prompt, triggerWord, shortReplyThreshold, sampling, outputFormat, skipExisting, gbcEnabled };

  const outputChoice = captionMode ? 'txt_caption' : outputFormat;
  const rememberPrompt = () => {
    const key = hybridPromptKey(presetId, outputFormat);
    if (prompt === activePreset?.prompt) delete editedPrompts.current[key];
    else editedPrompts.current[key] = prompt;
  };

  const applyPreset = (id: string, reset = false) => {
    if (processing) return;
    const preset = allPresets.find(p => p.id === id);
    if (!preset) return;
    rememberPrompt();
    const next = applyHybridPreset(preset, vlmValues, preferExisting);
    const key = hybridPromptKey(id, next.outputFormat);
    if (reset) delete editedPrompts.current[key];
    setPresetId(id);
    setGbcEnabled(next.gbcEnabled ?? false);
    setPrompt(editedPrompts.current[key] ?? next.prompt);
    setTriggerWord(next.triggerWord);
    setShortReplyThreshold(next.shortReplyThreshold);
    setSampling(next.sampling);
    setOutputFormat(next.outputFormat);
    setSkipExisting(next.skipExisting);
  };

  const persistPresets = (list: HybridPromptPreset[]) => {
    try {
      localStorage.setItem(CUSTOM_PRESETS_KEY, JSON.stringify(list));
      setCustomPresets(list);
      return true;
    } catch (error) {
      taskLogs.appendCatchError(errorText(error), t('pages.errorPrefix'));
      return false;
    }
  };

  const handleSavePreset = () => {
    const name = newPresetName.trim();
    if (!name || processing) return;
    const existing = customPresets.find(p => p.name === name);
    const id = existing ? existing.id : `u_${Date.now()}`;
    if (!persistPresets(saveHybridPreset(customPresets, name, id, vlmValues, { captionMode, preserveTags, nlOnly }))) return;
    delete editedPrompts.current[hybridPromptKey(id, outputFormat)];
    setPresetId(id);
    setShowSaveModal(false);
    setNewPresetName('');
  };

  const changeOutput = (value: TagOutputChoice | 'txt_caption', current?: HybridPromptPreset) => {
    const next = selectHybridOutput(value, current, outputFormat, prompt, editedPrompts.current);
    setOutputFormat(next.outputFormat);
    setPresetId(next.presetId);
    setPrompt(next.prompt);
  };

  const handleDeletePreset = () => {
    if (processing) return;
    if (!persistPresets(customPresets.filter(p => p.id !== presetId))) return;
    for (const key of Object.keys(editedPrompts.current)) {
      if (key.startsWith(presetId + ':')) delete editedPrompts.current[key];
    }
    changeOutput(outputChoice);
  };

  const handleFormatChange = (value: string) => {
    if (processing || value === outputChoice) return;
    if (value !== 'txt_caption' && !isOneOf(TAG_OUTPUT_CHOICES, value)) return;
    rememberPrompt();
    changeOutput(value, activePreset);
  };

  const enterPhase = (next: Exclude<Phase, ''>, message: string) => {
    phaseRef.current = next;
    phaseDoneRef.current = false;
    setPhase(next);
    (next === 'refining' ? refineGate : taggerGate).current.begin();
    setPCur(0); setPTot(0);
    runStats.reset();
    taskLogs.appendLog(message, 'info');
    updateTask('hybrid-tagger', { status: 'running', current: 0, total: 0, message });
  };

  const handleStart = async () => {
    if (!canStart || processing || phaseRef.current) return;
    cancelRequestedRef.current = false;
    cancelledRef.current = null;
    let failures = 0;
    let warnings = 0;
    // 任务面板已落定完成、警告或出错
    let settled = false;
    const count = (result: unknown) => {
      const counts = processResult(result);
      failures += counts?.fail_count ?? 0;
      warnings += counts?.warning_count ?? 0;
    };
    const stopped = () => cancelRequestedRef.current || cancelledRef.current !== null;
    // 事件回调随时会写入 cancelledRef，经函数读取，类型才不会被上面的置空收窄成 null
    const cancelSummary = () => cancelledRef.current?.summary;
    setProcessing(true); setPCur(0); setPTot(0); setIsDone(false); setHasErr(false);
    runStats.reset();
    addTask('hybrid-tagger', t('hybridTagger.taskName'));
    taskLogs.setInitialLog();

    try {
      // MOSS 的输入可以是普通标签，仅同类 MOSS 成品满足跳过条件。
      if (preferExisting && (!skipExisting || mossFormat)) {
        enterPhase('converting', t('hybridTagger.phaseConverting'));
        count(await invoke('prepare_hybrid_tags', {
          options: {
            input_path: inputPath,
            model_id: selectedModel,
            file_format: output.output_format,
            json_simplified: output.json_simplified,
            ...(mossFormat && { moss_format: mossFormat }),
            recursive,
          } satisfies PrepareHybridTagsOptions,
        }));
        if (stopped()) return;
      }

      // 本地结果写进专用中间文件，正式标签由 VLM 调优完成后写入
      enterPhase('tagging', t('hybridTagger.phaseTagging'));
      count(await invoke('start_tagging', {
        options: buildTaggerOptions({ input_path: inputPath, recursive }, {
          model_id: selectedModel,
          general_threshold: genTh,
          character_threshold: charTh,
          enabled_categories: [...enabledCats],
          use_gpu: useGpu,
          replace_underscore: replaceUnderscore,
          ...output,
          escape_parentheses: escapeParentheses,
          existing_tags_action: preferExisting ? 'skip' : 'overwrite',
          hybrid_mode: true,
        }),
      }));
      if (stopped()) return;

      // LLM 二次确认与调优（就地更新标签文件）
      enterPhase('refining', t('hybridTagger.phaseRefining'));
      count(await invoke('start_tag_refining', {
        options: {
          input_path: inputPath,
          output_path: inputPath,
          api_endpoint: api.endpoint,
          api_key: api.apiKey,
          model_name: api.modelName,
          prompt: applyTriggerWord(prompt, triggerWord),
          temperature: sampling.temperature,
          image_size: sampling.imageSize,
          image_detail: sampling.imageDetail,
          top_p: sampling.topP,
          short_reply_threshold: shortReplyThreshold,
          request_interval_ms: toIntervalMs(sampling.intervalSec),
          concurrency: sampling.concurrency,
          request_timeout_sec: requestTimeoutSec,
          recursive,
          // JSON 写回：回复带字段分段时按 LLM 的归属重排 count/appearance/tags/environment，
          // 没有分段时差量写回（保留原字段归属，只应用增删）
          file_format: output.output_format,
          ...(mossFormat && { moss_format: mossFormat }),
          // 自然语言打标：LLM 回复整段写入 txt，不做标签解析（仅 txt 有意义）
          caption_mode: !isJson && captionMode,
          // MOSS 写入描述开头，普通 JSON 追加到 artist。
          trigger_word: triggerWord,
          // 只归类不增删：标签集合由后端保证恒定（仅 JSON 有字段结构）
          preserve_tags: isJson && preserveTags,
          nl_only: isJson && nlOnly,
          ...(refineWithGbc ? { gbc } : {}),
          hybrid_mode: true,
          skip_existing_labels: preferExisting && skipExisting,
        } satisfies TagRefineOptions,
      }));
      // 与批处理页同一规则：命令可能先于 done 事件返回，点过取消又没收到这一阶段的 done 时按取消收尾
      const status = settledTaskStatus({
        cancelled: cancelledRef.current !== null, cancelRequested: cancelRequestedRef.current,
        doneSeen: phaseDoneRef.current, failed: failures > 0 || warnings > 0,
      });
      if (status === 'cancelled') return;

      settled = true;
      if (status === 'warning') {
        const message = warnings > 0
          ? t('hybridTagger.doneWithWarnings', { warnings, failures })
          : t('hybridTagger.doneWithFailures', { n: failures });
        setHasErr(true);
        taskLogs.appendLog(message, 'warning');
        updateTask('hybrid-tagger', { status: 'warning', message });
      } else {
        taskLogs.appendLog(t('hybridTagger.allDone'), 'success');
        updateTask('hybrid-tagger', { status: 'done', message: t('hybridTagger.allDone') });
      }
      runStats.summarize(taskLogs);
    } catch (error: unknown) {
      const text = errorText(error);
      if (cancelRequestedRef.current && isCancelMessage(text)) {
        if (!textsOverlap(cancelSummary(), text)) taskLogs.appendLog(text, 'warning');
        cancelledRef.current ??= { summary: text };
      } else {
        settled = true;
        taskLogs.appendCatchError(text, t('pages.errorPrefix'));
        setHasErr(true);
        updateTask('hybrid-tagger', { status: 'error', message: text });
      }
    } finally {
      if (!settled) {
        // 后端的取消汇总没在命令返回前送到（晚到的事件不再接收），补一条终态日志
        const summary = cancelSummary();
        if (summary === undefined) taskLogs.appendLog(t('header.cancelled'), 'warning');
        updateTask('hybrid-tagger', summary ? { status: 'cancelled', message: summary } : { status: 'cancelled' });
      }
      setIsDone(true);
      setProcessing(false);
      phaseRef.current = '';
      setPhase('');
      notifyTaggerModelsChanged();
    }
  };

  const clearLogs = () => { setLogs([]); setIsDone(false); setHasErr(false); runStats.reset(); };
  const cancelCommand = cancelCommandFor(phase);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-4)' }}>
      <DatasetPathPanel value={inputPath} onChange={setInputPath} recursive={recursive} onRecursive={setRecursive} />

      {/* 本地模型 | LLM 模型 —— 一行两块 */}
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 'var(--space-4)', alignItems: 'stretch' }}>
        <div className="tool-panel" style={{ marginBottom: 0 }}>
          <div className="tool-panel-header">
            <span className="tool-panel-title">{t('hybridTagger.localPhase')}</span>
            <div style={{ display: 'flex', gap: 4 }}>
              <DeviceToggle useGpu={useGpu} onChange={setUseGpu} />
            </div>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-3)' }}>
            <TaggerModelSelect models={models} value={selectedModel} onChange={setSelectedModel}
              formatLabel={m => m.name + (m.is_downloaded ? ' ✓' : ' ⬇')} />
            {needsDownloadToken && <div style={{ fontSize: 11, color: 'var(--color-warning)' }}>{t('aiTagger.requiresToken')}</div>}
            <TaggerCategoryGrid enabled={enabledCats} onChange={setEnabledCats} supported={cur?.supported_categories} />
            <ThresholdSliders general={genTh} character={charTh} onGeneral={setGenTh} onCharacter={setCharTh} />
            <div style={{ display: 'flex', gap: 'var(--space-4)', flexWrap: 'wrap' }}>
              <Checkbox checked={replaceUnderscore} onChange={setReplaceUnderscore} label={t('aiTagger.replaceUnderscore')} size={14} />
              <span title={t('aiTagger.escapeParenthesesTip')}>
                <Checkbox checked={escapeParentheses} onChange={setEscapeParentheses} label={t('aiTagger.escapeParentheses')} size={14} />
              </span>
              <span title={t('hybridTagger.preferExistingTip')}>
                <Checkbox checked={preferExisting} onChange={changePreferExisting} disabled={processing} label={t('hybridTagger.preferExisting')} size={14} />
              </span>
            </div>
          </div>
        </div>

        <LlmApiPanel api={api} compact equalPresetWidths={false} style={{ marginBottom: 0 }} />
      </div>

      <div className="hybrid-tuning-grid">
      <div className="tool-panel">
        <div className="tool-panel-header">
          <span className="tool-panel-title">{t('hybridTagger.llmPhase')}</span>

          <div className="hybrid-prompt-row">
            <CustomSelect compact value={presetId} onChange={applyPreset}
              options={allPresets.map(p => ({ value: p.id, label: p.name }))} style={{ width: 180, minWidth: 0 }} />
            <button className="btn btn-ghost btn-sm"
              aria-label={t('hybridTagger.savePreset')} title={t('hybridTagger.savePreset')}
              onClick={() => { setNewPresetName(isCustomPreset ? (activePreset?.name || '') : ''); setShowSaveModal(true); }}>
              <Save style={{ width: 13, height: 13 }} />
            </button>
            <button className="btn btn-ghost btn-sm" disabled={!isCustomPreset}
              aria-label={t('hybridTagger.deletePreset')}
              title={t('hybridTagger.deletePreset')} onClick={handleDeletePreset}>
              <Trash2 style={{ width: 13, height: 13 }} />
            </button>
            <button className="btn btn-ghost btn-sm" title={t('llmApi.resetDefault')} aria-label={t('llmApi.resetDefault')}
              onClick={() => applyPreset(presetId, true)}><RotateCcw size={14} /></button>

          </div>
        </div>
        <div>
          <section className="hybrid-settings-section">
            <div className="hybrid-settings-heading">
              <h3 className="hybrid-settings-title">{t('llmTagger.modelSettings')}</h3>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => { setPromptDraft(prompt); setEditingPrompt(true); }}>{t('gbc.editPrompt')}</button>
            </div>
            <LlmSamplingFields layout="panel" samplingFirst image maxConcurrency={MAX_CONCURRENCY} value={sampling} onChange={setSampling} />
          </section>
          <section className="hybrid-settings-section">
            <div className="hybrid-settings-heading">
              <h3 className="hybrid-settings-title">{t('gbc.analysisSettings')}</h3>
              <label className="hybrid-gbc-switch" title={!supportsNaturalLanguage ? t('gbc.naturalPresetRequired') : undefined}><span>{gbcLabel}</span><Switch checked={refineWithGbc} onChange={setGbcEnabled} disabled={processing || !supportsNaturalLanguage} aria-label={gbcLabel} size="sm" /></label>
            </div>
            {refineWithGbc && <>
              <GbcAnalysisFields models={gbcModels} value={gbcLimits} onChange={setGbcLimits} disabled={processing} />
              <Checkbox checked={saveGraph} onChange={setSaveGraph} disabled={processing} label={t('gbc.keepData')} size={14} />
            </>}
          </section>
          <section className="hybrid-settings-section">
            <h3 className="hybrid-settings-title">{t('hybridTagger.outputSettings')}</h3>
            <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)', gap: 'var(--space-3)' }}>
              <div className="form-group">
                <label id="hybrid-output-format" className="form-label">{t('hybridTagger.outputFormat')}</label>
                <CustomSelect labelledBy="hybrid-output-format" value={outputChoice} onChange={handleFormatChange}
                  disabled={processing} options={tagOutputOptions(t, 'hybrid')} />
              </div>
              <div className="form-group">
                <label htmlFor="hybrid-trigger-word" className="form-label" style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                  <Hash style={{ width: 12, height: 12, color: 'var(--color-text-tertiary)' }} /> {t('hybridTagger.triggerWord')}
                </label>
                <input id="hybrid-trigger-word" className="form-input" autoComplete="off" value={triggerWord} onChange={e => setTriggerWord(e.target.value)} />
              </div>
            </div>
            <div className="hybrid-output-options">
              <div className="hybrid-output-row">
                <div className="hybrid-threshold-option">
                  <label className="form-label" htmlFor="hybrid-short-reply-threshold" title={t('llmApi.shortReplyThresholdTip')}>
                    <span>{t('llmApi.shortReplyThreshold')}</span>
                    <span className="hybrid-threshold-value">{shortReplyThreshold}</span>
                  </label>
                  <input id="hybrid-short-reply-threshold" type="range" min={SHORT_REPLY_THRESHOLD.min} max={SHORT_REPLY_THRESHOLD.max} step={1} value={shortReplyThreshold} onChange={e => setShortReplyThreshold(Number(e.target.value))} />
                </div>
                <div className="form-group" style={{ marginBottom: 0 }}>
                  <label className="form-label" htmlFor="hybrid-request-timeout" title={t('llmApi.requestTimeoutTip')} style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                    <Clock style={{ width: 12, height: 12, color: 'var(--color-text-tertiary)' }} /> {t('llmApi.requestTimeout')}
                  </label>
                  <NumberInput id="hybrid-request-timeout" integer min={REQUEST_TIMEOUT_SEC.min} max={REQUEST_TIMEOUT_SEC.max} step={1}
                    fallback={REQUEST_TIMEOUT_SEC.default} value={requestTimeoutSec} onChange={setRequestTimeoutSec}
                    title={t('llmApi.requestTimeoutTip')} />
                </div>
              </div>
              <span title={preferExisting ? undefined : t('hybridTagger.skipExistingRequiresReuse')}>
                <Checkbox checked={skipExisting} onChange={setSkipExisting} disabled={processing || !preferExisting} size={14} label={t('hybridTagger.skipExisting')} />
              </span>
            </div>
          </section>
        </div>
      </div>

      <div className="hybrid-run-column" style={{ minWidth: 0, display: 'flex', flexDirection: 'column', gap: 'var(--space-4)' }}>
      <ProcessButton
        processing={processing}
        onStart={handleStart}
        disabled={!canStart}
        cancelCommand={cancelCommand}
        startText={t('hybridTagger.startText')}
        processingText={
          phase === 'converting' ? t('hybridTagger.phaseShortConverting')
          : phase === 'tagging' ? t('hybridTagger.phaseShortTagging')
          : phase === 'refining' ? t('hybridTagger.phaseShortRefining')
          : t('pages.processing')
        }
        onCancelLog={message => {
          cancelRequestedRef.current = true;
          taskLogs.appendLog(message, 'warning');
          // 阶段刚切换、按钮还没重新渲染时，按钮带的仍是上一阶段的取消命令
          const actual = cancelCommandFor(phaseRef.current);
          if (actual !== cancelCommand) void invoke(actual).catch(() => {});
        }}
      />
      <ProgressLog
        current={pCur}
        total={pTot}
        logs={logs}
        isDone={isDone}
        hasError={hasErr}
        onClearLogs={clearLogs}
        headerExtra={runStats.headerExtra}
      />

      </div>
      </div>
      <Modal open={editingPrompt} onClose={() => setEditingPrompt(false)} title={t('gbc.editPrompt')} width="min(90vw, 900px)" maxWidth={900}>
        <label className="form-label" htmlFor="hybrid-prompt">{t('hybridTagger.promptLabel')}</label>
        <textarea id="hybrid-prompt" className="form-input" value={promptDraft} onChange={e => setPromptDraft(e.target.value)} style={{ minHeight: '50vh', fontFamily: 'monospace', fontSize: 12, lineHeight: 1.6, resize: 'vertical' }} />
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 }}>
          <button className="btn btn-secondary" onClick={() => setEditingPrompt(false)}>{t('common.cancel')}</button>
          <button className="btn btn-primary" disabled={processing} onClick={() => { setPrompt(promptDraft); setEditingPrompt(false); }}>{t('common.save')}</button>
        </div>
      </Modal>

      <Modal open={showSaveModal} onClose={() => setShowSaveModal(false)} title={t('hybridTagger.savePreset')}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-3)' }}>
          <input className="form-input" autoFocus value={newPresetName}
            placeholder={t('hybridTagger.presetNamePlaceholder')}
            onChange={e => setNewPresetName(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') handleSavePreset(); }} />
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 'var(--space-2)' }}>
            <button className="btn btn-secondary btn-sm" onClick={() => setShowSaveModal(false)}>{t('common.cancel')}</button>
            <button className="btn btn-primary btn-sm" disabled={!newPresetName.trim()} onClick={handleSavePreset}>{t('common.save')}</button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
