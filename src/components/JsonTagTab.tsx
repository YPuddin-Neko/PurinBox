import { useState, useEffect, useMemo, useCallback, forwardRef, useImperativeHandle, type CSSProperties } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { open as dialogOpen } from '@tauri-apps/plugin-dialog';
import { useTranslation } from 'react-i18next';
import {
  ArrowLeftRight, Sparkles, Eye, ListPlus, ListX, BarChart3, Filter, Code, Trash2, CopyX,
  Lock, User, Layers, Shirt, Tags, TreePine,
} from 'lucide-react';
import { JSON_FIELDS, collectAllTags, jsonTagPreview, moveJsonTag, type JsonTagData } from '../utils/jsonTagFields';
import { dedupeTags, getJsonStatColor, splitTagInput, tagKey } from '../utils/tagText';
import { saveFailureAlert, saveFailures, settleSaved } from '../utils/tagSave';
import { ensureAssetScope } from '../utils/assetScope';
import type { SaveAllResult } from '../api/commandOptions';
import { useFilteredImageSelection } from '../hooks/useFilteredImageSelection';
import { useTagStats } from '../hooks/useTagStats';
import { useTagTranslation } from '../hooks/useTagTranslation';
import { useDragResize } from '../hooks/useDragResize';
import { useTagFieldDrag } from '../hooks/useTagFieldDrag';
import TagChipList from './TagChipList';
import ImageGridColumn from './ImageGridColumn';
import TagStatsPanel from './TagStatsPanel';
import ScopeToggle, { type BatchScope } from './ScopeToggle';
import TagAutocomplete from './TagAutocomplete';
import { ImagePreviewPane, OptionChips, PanelSaveButton, ResizeHandle, TagPanelHeader, TagStatsActions, ToolSidebar } from './TagEditorLayout';
import { Modal, AlertModal, ConfirmModal } from './Modal';
import MossTagPanels from './MossTagPanels';
import { mossDirty, mossText, saveMossFiles, type MossFile } from '../utils/mossDocument';

/** 结构化或解析失败的主文件均标为 parse_failed，避免普通标签编辑和批量保存覆盖原文。 */
interface JsonImageItem extends MossFile { filename: string; data: JsonTagData; simplified: boolean; has_json: boolean; parse_failed?: boolean; structured?: boolean; dirty?: boolean; }
interface JsonDataset { images: JsonImageItem[]; }

const sections = [
  { key: 'fixed', label: 'fixedSection', icon: Lock, color: '#f59e0b' },
  { key: 'character', label: 'characterSection', icon: User, color: '#f472b6' },
  { key: 'from_path', label: 'fromPathSection', icon: Layers, color: '#22d3ee' },
  { key: 'ai_output', label: 'aiOutputSection', icon: Sparkles, color: '#818cf8' },
] as const;
const listIcons = { appearance: Shirt, tags: Tags, environment: TreePine };
const countBadge = (color: string): CSSProperties => ({ fontSize: 9, padding: '0 5px', borderRadius: 6, background: `${color}14` });
const RED = '#f87171';

export interface JsonTagTabHandle {
  loadFolder: () => Promise<void>;
  saveAll: () => Promise<void>;
}

const JsonTagTab = forwardRef<JsonTagTabHandle, {
  recursive?: boolean;
  onDirtyChange?: (count: number) => void;
  onLoadingChange?: (loading: boolean) => void;
  onSavingChange?: (saving: boolean) => void;
}>(function JsonTagTab({ recursive = false, onDirtyChange, onLoadingChange, onSavingChange }, ref) {
  const { t } = useTranslation();
  const [images, setImages] = useState<JsonImageItem[]>([]);
  const [folderPath, setFolderPath] = useState('');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savingSingle, setSavingSingle] = useState(false);
  const [showSource, setShowSource] = useState(false);
  const [pendingLoad, setPendingLoad] = useState<'folder' | 'refresh'>();
  const [searchText, setSearchText] = useState('');
  const [filterMode, setFilterMode] = useState<'all' | 'tagged' | 'untagged'>('all');

  const translation = useTagTranslation();
  const { translations, translateProgress } = translation;
  const [alertMsg, setAlertMsg] = useState('');
  const col1 = useDragResize({ initial: 220, min: 160, max: 500, storageKey: 'json_col1w' });
  const col3 = useDragResize({ initial: 220, min: 160, max: 500, direction: -1, storageKey: 'json_col3w' });
  const preview = useDragResize({ initial: 220, min: 100, max: 500, axis: 'y', storageKey: 'json_previewh' });
  const tagLists = useMemo(() => images.map(image => collectAllTags(image.data)), [images]);
  const stats = useTagStats(tagLists, folderPath, translations);
  const { selectedTags, setSelectedTags, tagListMode, filteredStats } = stats;

  const [showBatchAddModal, setShowBatchAddModal] = useState(false);
  const [showBatchDeleteModal, setShowBatchDeleteModal] = useState(false);
  const [batchField, setBatchField] = useState('fixed.quality');
  const [batchTags, setBatchTags] = useState('');
  const [batchPosition, setBatchPosition] = useState<'prepend' | 'append'>('prepend');
  /** 批量添加/删除的应用范围：全部图片、当前图片或筛选图片 */
  const [batchScope, setBatchScope] = useState<BatchScope>('all');
  const [showSelDeleteModal, setShowSelDeleteModal] = useState(false);
  const [selDeleteScope, setSelDeleteScope] = useState<BatchScope>('all');

  const [col3Mode, setCol3Mode] = useState<'json' | 'stats'>('stats');
  const [tagFilterActive, setTagFilterActive] = useState(false);

  const filtered = useMemo(() => {
    let list = images.map((img, i) => ({ ...img, _i: i, dirty: img.dirty || mossDirty(img) }));
    if (searchText) {
      const q = searchText.toLowerCase();
      list = list.filter(img => {
        if (img.filename.toLowerCase().includes(q)) return true;
        // 搜索比筛选多带一个 nl（自然语言描述里也能搜到词）
        const all = [...collectAllTags(img.data), img.data.ai_output?.nl || ''];
        if (img.moss) all.push(...mossText(img.moss));
        return all.some(tag => tag.toLowerCase().includes(q));
      });
    }
    if (filterMode === 'tagged') list = list.filter(img => img.has_json);
    if (filterMode === 'untagged') list = list.filter(img => !img.has_json);
    if (tagFilterActive && selectedTags.size > 0) {
      const required = [...selectedTags];
      list = list.filter(img => required.every(tag => tagLists[img._i].includes(tag)));
    }
    return list;
  }, [images, searchText, filterMode, tagFilterActive, selectedTags, tagLists]);
  const hasFiltered = tagFilterActive && selectedTags.size > 0 && filtered.length > 0;
  const { selectedIdx, setSelectedIdx, position, goPrev, goNext } = useFilteredImageSelection(filtered);

  const handleLoadFolder = useCallback(async () => {
    const sel = await dialogOpen({ directory: true, multiple: false, title: t('tagEditor.selectFolder') });
    if (!sel) return;
    setLoading(true);
    try {
      await ensureAssetScope(sel as string);
      const r = await invoke<JsonDataset>('load_json_dataset', { folder: sel as string, recursive });
      setImages(r.images.map(img => ({ ...img, originalMoss: img.moss, dirty: false })));
      setSelectedIdx(r.images.length > 0 ? 0 : -1);
      setShowSource(false); setFolderPath(sel as string); setSearchText(''); setFilterMode('all');
    } catch (e) { setAlertMsg(String(e)); } finally { setLoading(false); }
  }, [recursive, t, setSelectedIdx]);
  const handleRefresh = useCallback(async () => {
    if (!folderPath) return;
    setLoading(true);
    try {
      await ensureAssetScope(folderPath);
      const r = await invoke<JsonDataset>('load_json_dataset', { folder: folderPath, recursive });
      setImages(r.images.map(img => ({ ...img, originalMoss: img.moss, dirty: false })));
    } catch (e) { setAlertMsg(String(e)); } finally { setLoading(false); }
  }, [folderPath, recursive]);

  const cur = selectedIdx >= 0 && selectedIdx < images.length ? images[selectedIdx] : null;
  const simplified = !!cur?.simplified;
  const editable = !!cur && !cur.parse_failed;
  // 批量操作只展示当前范围内所有可编辑文件都能保存的字段。
  const includesSimple = batchScope === 'current' ? simplified
    : (batchScope === 'filtered' ? filtered : images).some(image => !image.parse_failed && image.simplified);
  const batchFields = JSON_FIELDS.filter(field => !includesSimple || field.simplified);
  const visibleBatchFieldOptions = batchFields.map(field => ({
    value: field.key, label: `${field.name} - ${t(field.labelKey)}`,
  }));
  const targetField = batchFields.find(field => field.key === batchField);
  const dirtyCount = images.filter(i => i.dirty || mossDirty(i)).length;
  const canSwitch = cur?.moss && cur.moss_sidecar && !cur.structured;
  const showMoss = !!cur?.moss && (!canSwitch || !showSource);
  const busy = saving || savingSingle;
  const handleSaveSingle = useCallback(async () => {
    if (!cur || busy || loading) return;
    setSavingSingle(true);
    try {
      if (showMoss) {
        const { failures, settle } = await saveMossFiles([cur], args => invoke('save_moss_document', args));
        setImages(settle);
        if (failures.length) setAlertMsg(saveFailureAlert(failures, t));
      } else if (cur.dirty && !cur.parse_failed) {
        const sent = new Map([[cur.path, cur.data]]);
        await invoke('save_single_json_file', { imagePath: cur.path, data: cur.data, simplified: cur.simplified });
        setImages(previous => settleSaved(previous, sent, [], image => image.data));
      }
    } catch (e) {
      setAlertMsg(`${t('tagEditor.saveFailed')}: ${String(e)}`);
    } finally { setSavingSingle(false); }
  }, [cur, t, showMoss, busy, loading]);
  const handleSaveAll = useCallback(async () => {
    if (busy || loading) return;
    const dirty = images.filter(i => i.dirty && !i.parse_failed);
    setSaving(true);
    try {
      const moss = await saveMossFiles(images, args => invoke('save_moss_document', args));
      setImages(moss.settle);
      const failures = dirty.length ? saveFailures(await invoke<SaveAllResult>('save_all_json_files', {
        items: dirty.map(({ path, data, simplified }) => ({ path, data, simplified })),
      })) : [];
      const sent = new Map(dirty.map(i => [i.path, i.data]));
      setImages(previous => settleSaved(previous, sent, failures, image => image.data));
      const errors = [...moss.failures, ...failures];
      if (errors.length) setAlertMsg(saveFailureAlert(errors, t));
    } catch (e) {
      setAlertMsg(`${t('tagEditor.saveFailed')}: ${String(e)}`);
    } finally { setSaving(false); }
  }, [images, t, busy, loading]);

  const requestLoad = useCallback(async (action: 'folder' | 'refresh') => {
    if (busy || loading) return;
    if (images.some(mossDirty)) setPendingLoad(action);
    else await (action === 'folder' ? handleLoadFolder() : handleRefresh());
  }, [images, busy, loading, handleLoadFolder, handleRefresh]);

  useImperativeHandle(ref, () => ({
    loadFolder: () => requestLoad('folder'),
    saveAll: handleSaveAll,
  }), [requestLoad, handleSaveAll]);

  useEffect(() => { onDirtyChange?.(dirtyCount); }, [dirtyCount, onDirtyChange]);
  useEffect(() => { onLoadingChange?.(loading); }, [loading, onLoadingChange]);
  useEffect(() => { onSavingChange?.(busy); }, [busy, onSavingChange]);

  const taggedCount = images.filter(image => image.has_json).length;
  const currentTags = useMemo(() => new Set(cur ? collectAllTags(cur.data) : []), [cur]);
  const updateData = useCallback((fn: (data: JsonTagData) => JsonTagData) => {
    setImages(previous => previous.map((image, index) => {
      if (index !== selectedIdx || image.parse_failed) return image;
      const data = fn(image.data);
      return data === image.data ? image : { ...image, data, dirty: true };
    }));
  }, [selectedIdx]);
  const tagDrag = useTagFieldDrag({
    scope: `${cur?.path ?? ''}:${simplified}`, revision: cur?.data, disabled: !cur || !!cur.parse_failed || loading,
    onDrop: (source, target) => updateData(data => moveJsonTag(data, source, target, simplified)),
  });
  /** keyOf 决定哪些写法算同一个标签：统计列表里选中的按原文（忽略大小写），手输的按 tagKey */
  const removeTags = (tags: Iterable<string>, scope: BatchScope, field: string, keyOf: (tag: string) => string) => {
    if (scope === 'current' && !editable || scope === 'filtered' && !hasFiltered) return;
    const filteredPaths = scope === 'filtered' ? new Set(filtered.map(image => image.path)) : null;
    const keys = new Set([...tags].map(keyOf));
    if (!keys.size) return;
    setImages(previous => previous.map((image, index) => {
      if (image.parse_failed || scope === 'current' && index !== selectedIdx || filteredPaths && !filteredPaths.has(image.path)) return image;
      let data = image.data;
      for (const definition of JSON_FIELDS) {
        if (field !== 'all' && definition.key !== field) continue;
        const values = definition.get(data), next = values.filter(tag => !keys.has(keyOf(tag)));
        if (next.length !== values.length) data = definition.set(data, next);
      }
      return data === image.data ? image : { ...image, data, dirty: true };
    }));
  };
  const handleSidebarBatchDelete = () => {
    removeTags(selectedTags, selDeleteScope, 'all', tag => tag.toLowerCase());
    setSelectedTags(new Set()); setShowSelDeleteModal(false);
  };
  // 手输的标签与文件里的比较两侧都按 tagKey：存的 long_hair 和输入的 Long Hair 是同一个标签
  const handleBatchAdd = () => {
    const tags = splitTagInput(batchTags), field = targetField;
    if (!field || !tags.length || batchScope === 'current' && !editable || batchScope === 'filtered' && !hasFiltered) return;
    const filteredPaths = batchScope === 'filtered' ? new Set(filtered.map(image => image.path)) : null;
    setImages(previous => previous.map((image, index) => {
      if (image.parse_failed || batchScope === 'current' && index !== selectedIdx || filteredPaths && !filteredPaths.has(image.path)) return image;
      const values = field.get(image.data), keys = new Set(values.map(tagKey));
      const incoming = tags.filter(tag => !keys.has(tagKey(tag)));
      if (!incoming.length) return image;
      const data = field.set(image.data, batchPosition === 'prepend' ? [...incoming, ...values] : [...values, ...incoming]);
      return { ...image, data, dirty: true };
    }));
    setBatchTags(''); setShowBatchAddModal(false);
  };
  const handleBatchDelete = () => {
    if (batchField !== 'all' && !targetField) return;
    const tags = splitTagInput(batchTags);
    if (!tags.length || batchScope === 'current' && !editable || batchScope === 'filtered' && !hasFiltered) return;
    removeTags(tags, batchScope, batchField, tagKey);
    setBatchTags(''); setShowBatchDeleteModal(false);
  };
  const handleDeduplicateTags = () => {
    setImages(previous => previous.map(image => {
      if (image.parse_failed) return image;
      let data = image.data;
      const seen = new Set<string>();
      for (const field of JSON_FIELDS) data = field.set(data, dedupeTags(field.get(data), seen).tags);
      return data === image.data ? image : { ...image, data, dirty: true };
    }));
  };
  const sourceSwitch = canSwitch && (
    <button className="btn btn-ghost tag-header-btn" type="button" onClick={() => setShowSource(v => !v)}>
      <ArrowLeftRight size={12} />{showMoss ? t('mossEditor.original') : 'MOSS'}
    </button>
  );
  const parseFailedBadge = cur?.parse_failed && (
    <span style={{ fontSize: 10, color: RED, fontWeight: 600, padding: '1px 6px', borderRadius: 4,
      background: 'rgba(248,113,113,0.12)', border: '1px solid rgba(248,113,113,0.3)' }}>
      {t(cur.structured ? 'gbc.structuredReadonly' : 'jsonTag.parseFailed')}
    </span>
  );
  const formatBadge = editable && (
    <span style={{ fontSize: 9, padding: '2px 8px', borderRadius: 10, fontWeight: 700,
      background: simplified ? 'rgba(34,197,94,0.15)' : 'rgba(99,102,241,0.15)', color: simplified ? '#22c55e' : '#818cf8',
      border: `1px solid ${simplified ? 'rgba(34,197,94,0.25)' : 'rgba(99,102,241,0.25)'}` }}>
      {simplified ? t('jsonTag.simplified') : t('jsonTag.full')}
    </span>
  );

  return (
    <div style={{ flex: 1, display: 'flex', overflow: 'hidden', minHeight: 0 }} onKeyDown={e => {
      if (!cur?.moss || e.defaultPrevented || e.nativeEvent.isComposing || pendingLoad || alertMsg) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); void handleSaveSingle(); return; }
      if (!showMoss || (e.target as HTMLElement).closest('input, textarea, [contenteditable], .cs-root')) return;
      if (e.key === 'ArrowLeft') { e.preventDefault(); goPrev(); }
      if (e.key === 'ArrowRight') { e.preventDefault(); goNext(); }
    }}>
      <ImageGridColumn key={folderPath} width={col1.size} items={filtered} total={images.length} tagged={taggedCount}
        search={searchText} onSearch={setSearchText} filter={filterMode} onFilter={setFilterMode}
        selected={selectedIdx} onSelect={setSelectedIdx} onRefresh={folderPath ? () => void requestLoad('refresh') : undefined} loading={loading}
        badge={image => image.moss ? ('items' in image.moss ? 'Layout' : 'Caption') : image.has_json ? String(collectAllTags(image.data).length) : null} />

      <ResizeHandle axis="x" onMouseDown={col1.onMouseDown} />

      {showMoss && cur?.moss ? (
        <MossTagPanels key={cur.path} path={cur.path} filename={cur.filename} index={position} total={filtered.length}
          onPrev={goPrev} onNext={goNext} doc={cur.moss} dirty={mossDirty(cur)} saving={busy} save={handleSaveSingle}
          toggleSource={sourceSwitch}
          update={moss => setImages(previous => previous.map(image => image.path === cur.path && image.moss !== moss ? { ...image, moss } : image))} />
      ) : <>
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', minWidth: 0, overflow: 'hidden' }}>
        <ImagePreviewPane path={cur?.path} filename={cur?.filename} index={position} total={filtered.length}
          onPrev={goPrev} onNext={goNext} badge={parseFailedBadge} style={{ height: preview.size, flexShrink: 0 }} />

        <ResizeHandle axis="y" onMouseDown={preview.onMouseDown} />

        <div className="tag-card" style={{ flex: 1, minHeight: 0 }}>
          <TagPanelHeader icon={Sparkles} color="#22d3ee" title={t('jsonTag.jsonEditor')} extra={formatBadge}>
            <div className="tag-header-actions">
              {sourceSwitch}
              <PanelSaveButton saving={savingSingle} disabled={!cur || !cur.dirty || saving} onClick={handleSaveSingle} />
            </div>
          </TagPanelHeader>

          <div {...tagDrag.editorProps} style={{ flex: 1, overflowY: 'auto', padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: 14 }}>
            {!cur ? <span style={{ fontSize: 11, color: 'var(--color-text-tertiary)', fontStyle: 'italic' }}>{t('tagEditor.selectToEdit')}</span> : (<>
              {sections.filter(section => !simplified || section.key !== 'from_path').map(section => (
                <div key={section.key} style={{ marginBottom: 8 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 10, fontWeight: 700, marginBottom: 6, color: section.color }}>
                    <section.icon size={11} /><span>{t(`jsonTag.${section.label}`)}</span>
                    {section.key === 'from_path' && <span style={countBadge(section.color)}>{cur.data.from_path.appearance.length}</span>}
                  </div>
                  {JSON_FIELDS.filter(field => field.section === section.key && (!simplified || field.simplified)).map(field => {
                    const Icon = field.section === 'ai_output' && field.kind === 'list' ? listIcons[field.name as keyof typeof listIcons] : null;
                    return (
                      <div key={field.key} style={{ marginBottom: 6 }}>
                        {field.section !== 'from_path' && (
                          <div style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: Icon ? 10 : 9, fontWeight: 600, color: field.color,
                            opacity: Icon ? 1 : 0.7, marginBottom: Icon ? 4 : 2 }}>
                            {Icon && <Icon size={11} />}
                            <span>
                              {field.name === 'name' && simplified
                                ? `character - ${t('jsonTag.fieldCharacter')}`
                                : t(`jsonTag.${Icon ? field.name : field.name + 'Label'}`)}
                            </span>
                            {Icon && <span style={countBadge(field.color)}>{field.get(cur.data).length}</span>}
                          </div>
                        )}
                        <fieldset disabled={cur.parse_failed} style={{ padding: '5px 8px', borderRadius: 'var(--radius-md)', margin: 0, minWidth: 0,
                          background: `${field.color}${Icon ? '14' : '0f'}`, border: `1px solid ${field.color}${Icon ? '40' : '26'}` }}>
                          <TagChipList key={cur.path + field.key} values={field.get(cur.data)} translations={translations} color={field.color}
                            fieldDrag={tagDrag.bindField(field.key)} onChange={values => updateData(data => field.set(data, values))} />
                        </fieldset>
                      </div>
                    );
                  })}
                </div>
              ))}
              <div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 5, marginBottom: 6 }}>
                  <Eye style={{ width: 11, height: 11, color: '#94a3b8' }} />
                  <span style={{ fontSize: 10, fontWeight: 700, color: '#94a3b8' }}>{t('jsonTag.nlSection')}</span>
                </div>
                <textarea className="form-input" value={cur.data.ai_output.nl || ''} disabled={cur.parse_failed}
                  onChange={e => { const nl = e.target.value; updateData(d => d.ai_output.nl === nl ? d : ({ ...d, ai_output: { ...d.ai_output, nl } })); }}
                  style={{ fontSize: 11, minHeight: 56, resize: 'vertical', lineHeight: 1.6, borderRadius: 8, padding: '6px 10px' }} />
              </div>
            </>)}
          </div>
        </div>
      </div>

      <ResizeHandle axis="x" onMouseDown={col3.onMouseDown} />

      <div className="tag-card" style={{ width: col3.size, minWidth: 160, maxWidth: 500, flexShrink: 0, flexDirection: 'row' }}>
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
          <TagPanelHeader icon={col3Mode === 'stats' ? BarChart3 : Code} color="#60a5fa"
            title={col3Mode === 'stats' ? (tagListMode === 'common' ? t('tagEditor.commonTags') : t('tagEditor.allTags')) : t('jsonTag.tagContent')}
            extra={col3Mode === 'stats' && <span className="tag-panel-count" style={{ background: 'rgba(96,165,250,0.1)', color: '#60a5fa' }}>{filteredStats.length}</span>}>
            <div className="tag-header-actions">
              {col3Mode === 'stats' && (
                <TagStatsActions stats={stats} translation={translation} disabled={images.length === 0} onError={setAlertMsg} spinner />
              )}
              <button className="btn btn-ghost btn-sm tag-icon-btn" onClick={() => setCol3Mode(m => m === 'json' ? 'stats' : 'json')}
                title={col3Mode === 'json' ? t('tagEditor.allTags') : t('jsonTag.tagContent')}
                style={{ color: col3Mode === 'stats' ? '#60a5fa' : undefined }}>
                {col3Mode === 'json' ? <BarChart3 style={{ width: 12, height: 12 }} /> : <Code style={{ width: 12, height: 12 }} />}
              </button>
            </div>
          </TagPanelHeader>

          {col3Mode === 'stats' ? (
            <TagStatsPanel stats={stats} translations={translations} currentTags={currentTags} total={images.length} colorOf={getJsonStatColor}
              filteredCount={filtered.length} filterActive={tagFilterActive} onClearFilter={() => setTagFilterActive(false)} progress={translateProgress} />
          ) : (
            <div style={{ flex: 1, overflowY: 'auto', padding: '10px 12px', fontSize: 11 }}>
              {!cur ? <span style={{ color: 'var(--color-text-tertiary)', fontStyle: 'italic' }}>{t('jsonTag.selectToView')}</span> : (
                <pre style={{ margin: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-all', fontFamily: '"SF Mono","Fira Code","Cascadia Code",Menlo,Consolas,monospace',
                  fontSize: 10, lineHeight: 1.7, color: 'var(--color-text-primary)' }}>
                  {JSON.stringify(jsonTagPreview(cur.data, simplified), null, 2)}
                </pre>
              )}
            </div>
          )}
        </div>

        {col3Mode === 'stats' && <ToolSidebar items={[
          { icon: Filter, label: t('tagEditor.filterByTag'), pressed: tagFilterActive, onClick: () => setTagFilterActive(v => !v), disabled: images.length === 0, color: tagFilterActive ? 'var(--color-accent-primary)' : undefined },
          { icon: ListPlus, label: t('tagEditor.batchAdd'), disabled: images.length === 0, onClick: () => {
            setBatchField(simplified ? 'ai_output.tags' : 'fixed.quality'); setBatchTags(''); setBatchPosition('prepend'); setBatchScope('all'); setShowBatchAddModal(true);
          } },
          { icon: ListX, label: t('jsonTag.batchDelete'), disabled: images.length === 0, onClick: () => {
            setBatchField('all'); setBatchTags(''); setBatchScope('all'); setShowBatchDeleteModal(true);
          } },
          { icon: CopyX, label: t('tagEditor.dedupeTags'), onClick: handleDeduplicateTags, disabled: images.length === 0, color: '#f59e0b' },
          { icon: Trash2, label: t('tagEditor.deleteSelected'), onClick: () => { setSelDeleteScope('all'); setShowSelDeleteModal(true); },
            disabled: selectedTags.size === 0, color: selectedTags.size > 0 ? RED : undefined },
        ]} />}
      </div>

      </>}
      <ConfirmModal open={!!pendingLoad} message={t('sdMetadata.discardChanges')} confirmText={t('sdMetadata.discard')}
        cancelText={t('sdMetadata.keepEditing')} onClose={() => setPendingLoad(undefined)}
        onConfirm={() => void (pendingLoad === 'folder' ? handleLoadFolder() : handleRefresh())} />

      <Modal open={showBatchAddModal} onClose={() => setShowBatchAddModal(false)} title={t('tagEditor.batchAddTitle')} width={440} sectioned
        headerIcon={<ListPlus size={16} color="#4ade80" />}>
        <OptionChips legend={t('jsonTag.targetField')} options={visibleBatchFieldOptions} value={batchField} onChange={setBatchField} />
        <OptionChips legend={t('tagEditor.position')} value={batchPosition} onChange={setBatchPosition} color="#4ade80"
          options={[{ value: 'prepend', label: t('tagEditor.prepend') }, { value: 'append', label: t('tagEditor.append') }]} />
        <ScopeToggle value={batchScope} onChange={setBatchScope} hasCurrent={editable} hasFiltered={hasFiltered} />
        <label className="form-label" style={{ fontSize: 11 }}>{t('tagEditor.tagContent')}</label>
        <TagAutocomplete multi value={batchTags} onChange={setBatchTags} onSelect={handleBatchAdd} autoFocus placeholder="tag1, tag2, tag3" />
        <div className="tag-batch-actions">
          <button className="btn btn-ghost" onClick={() => setShowBatchAddModal(false)}>{t('common.cancel')}</button>
          <button className="btn btn-primary" onClick={handleBatchAdd}
            disabled={!targetField || !batchTags.trim() || (batchScope === 'current' && !editable) || (batchScope === 'filtered' && !hasFiltered)}>
            <ListPlus style={{ width: 12, height: 12 }} />{t('jsonTag.batchApplyAdd')}
          </button>
        </div>
      </Modal>
      <Modal open={showBatchDeleteModal} onClose={() => setShowBatchDeleteModal(false)} title={t('tagEditor.batchDeleteTitle')} variant="warning" width={440} sectioned
        headerIcon={<ListX size={16} color={RED} />}>
        <OptionChips legend={t('jsonTag.targetField')} value={batchField} onChange={setBatchField} color={RED}
          options={[{ value: 'all', label: t('jsonTag.allFields') }, ...visibleBatchFieldOptions]} />
        <ScopeToggle value={batchScope} onChange={setBatchScope} hasCurrent={editable} hasFiltered={hasFiltered} color={RED} />
        <label className="form-label" style={{ fontSize: 11 }}>{t('tagEditor.tagContent')}</label>
        <TagAutocomplete multi value={batchTags} onChange={setBatchTags} onSelect={handleBatchDelete} autoFocus placeholder="tag1, tag2, tag3" />
        <div className="tag-batch-actions">
          <button className="btn btn-ghost" onClick={() => setShowBatchDeleteModal(false)}>{t('common.cancel')}</button>
          <button className="btn btn-danger" onClick={handleBatchDelete}
            disabled={(batchField !== 'all' && !targetField) || !batchTags.trim() || (batchScope === 'current' && !editable) || (batchScope === 'filtered' && !hasFiltered)}>
            <ListX style={{ width: 12, height: 12 }} />{t('jsonTag.batchApplyDelete')}
          </button>
        </div>
      </Modal>
      <Modal open={showSelDeleteModal} onClose={() => setShowSelDeleteModal(false)} title={t('jsonTag.deleteSelectedTitle')} variant="warning" width={440} sectioned
        headerIcon={<Trash2 size={16} color={RED} />}>
        <div>{t('tagEditor.deleteTagsHint', { n: selectedTags.size })}</div>
        <div style={{ maxHeight: 96, overflowY: 'auto', display: 'flex', flexWrap: 'wrap', gap: 4, padding: 8, margin: '8px 0',
          background: 'rgba(248,113,113,0.04)', border: '1px solid rgba(248,113,113,0.15)', borderRadius: 8 }}>
          {[...selectedTags].map(tag => (
            <span key={tag} style={{ fontSize: 10, color: RED, background: 'rgba(248,113,113,0.1)', borderRadius: 12, padding: '2px 8px', overflowWrap: 'anywhere' }}>{tag}</span>
          ))}
        </div>
        <ScopeToggle value={selDeleteScope} onChange={setSelDeleteScope} hasCurrent={editable} hasFiltered={hasFiltered} color={RED} />
        <div className="tag-batch-actions">
          <button className="btn btn-ghost" onClick={() => setShowSelDeleteModal(false)}>{t('common.cancel')}</button>
          <button className="btn btn-danger" onClick={handleSidebarBatchDelete}
            disabled={(selDeleteScope === 'current' && !editable) || (selDeleteScope === 'filtered' && !hasFiltered)}>
            <Trash2 style={{ width: 12, height: 12 }} />
            {t(selDeleteScope === 'all' ? 'tagEditor.deleteFromAll' : selDeleteScope === 'filtered' ? 'tagEditor.deleteFromFiltered' : 'tagEditor.deleteFromCurrentOne')}
          </button>
        </div>
      </Modal>
      <AlertModal open={!!alertMsg} onClose={() => setAlertMsg('')} message={alertMsg} />
    </div>
  );
});

export default JsonTagTab;
