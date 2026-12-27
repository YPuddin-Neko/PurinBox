import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Eye, Plus, Scan, Sparkles, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useDragResize, useFlexRatioResize } from '../hooks/useDragResize';
import { bboxRegions } from '../utils/bboxRegions';
import {
  addMossRegion, dragMossBox, mossBox, toggleBorder, withMossBox,
  type MossCaption, type MossDocument, type MossItem, type MossLayout,
} from '../utils/mossDocument';
import { ImagePreviewPane, PanelSaveButton, ResizeHandle, TagPanelHeader } from './TagEditorLayout';
import CustomSelect from './CustomSelect';
import TagChipList from './TagChipList';
import Checkbox from './Checkbox';

function Description({ label, value, onChange, rows = 3, tone = 'is-detail' }: {
  label: string; value: string; onChange: (text: string) => void; rows?: number; tone?: string;
}) {
  const { t } = useTranslation();
  return <label className="gbc-desc-item">
    <span className="gbc-desc-head">
      <span className={`gbc-desc-badge ${tone}`}>{label}</span>
      <span className="gbc-desc-tools">{t('gbc.charsCount', { n: value.length })}</span>
    </span>
    <textarea className="form-input" rows={rows} aria-label={label} value={value} onChange={e => onChange(e.target.value)}
      style={{ fontSize: 12, lineHeight: 1.55, resize: 'vertical' }} />
  </label>;
}

function Captions({ doc, update }: { doc: MossCaption; update: (doc: MossCaption) => void }) {
  const { t } = useTranslation();
  return <div className="gbc-desc-stack">
    {(['long', 'medium', 'short'] as const).map((key, i) => (
      <Description key={key} label={t(`mossEditor.${key}`)} value={doc.caption[key]} rows={4 - i}
        tone={['is-detail', 'is-other', 'is-short'][i]}
        onChange={value => update({ ...doc, caption: { ...doc.caption, [key]: value } })} />
    ))}
  </div>;
}

function LayoutFields({ doc, index, update }: { doc: MossLayout; index: number; update: (doc: MossLayout) => void }) {
  const { t } = useTranslation();
  const selectLabel = useId();
  const item = doc.items[index];
  const target = item ?? doc.summary;
  const setItem = (next: MossItem) => update({ ...doc, items: doc.items.map((v, i) => i === index ? next : v) });
  const change = (patch: Partial<MossLayout['summary'] & MossItem>) => item
    ? setItem({ ...item, ...patch })
    : update({ ...doc, summary: { ...doc.summary, ...patch } });

  return <div className="gbc-desc-stack">
    <div className="gbc-desc-head">
      <span id={selectLabel} className="form-label" style={{ margin: 0 }}>{t(item ? 'mossEditor.type' : 'mossEditor.canvas')}</span>
      <CustomSelect compact labelledBy={selectLabel} style={{ width: 148 }}
        value={item ? item.label : doc.summary.canvas ?? 'single'}
        options={(item ? ['character', 'object', 'text'] : ['single', 'multi_panel', 'collage'])
          .map(value => ({ value, label: t(`mossEditor.${value}`) }))}
        onChange={value => {
          if (!item) return change({ canvas: value as MossLayout['summary']['canvas'] });
          const next = { ...item, label: value as MossItem['label'] };
          if (value !== 'text') delete next.text;
          setItem(next);
        }} />
    </div>
    {item?.label === 'text' && <Description label={t('mossEditor.visibleText')} value={item.text ?? ''}
      onChange={text => change({ text })} tone="is-short" rows={2} />}
    <Description label={t(item ? 'gbc.description' : 'mossEditor.summary')} value={target.caption}
      onChange={caption => change({ caption })} rows={item?.label === 'text' ? 2 : 3} />
    <div style={{ display: 'grid', gap: 10, gridTemplateColumns: 'repeat(2, minmax(0,1fr))' }}>
      <div>
        <div className="form-label">{t(item ? 'mossEditor.tags' : 'mossEditor.meta')}</div>
        <TagChipList values={(item ? item.tags : doc.summary.meta) ?? []} color="#818cf8" normalize={value => value.trim()}
          onChange={values => change(item ? { tags: values } : { meta: values })} />
      </div>
      <div>
        <div className="form-label">{t('mossEditor.palette')}</div>
        <TagChipList values={target.palette ?? []} color="#f59e0b" normalize={value => value.trim()}
          onChange={palette => change({ palette })} />
      </div>
    </div>
  </div>;
}

function Coordinates({ doc, index, update }: {
  doc: MossDocument; index: number; update: (doc: MossDocument) => void;
}) {
  const { t } = useTranslation();
  const box = mossBox(doc, index);
  const [draft, setDraft] = useState<{ axis: number; value: string }>();
  const { width, height } = 'items' in doc ? doc : { width: 1000, height: 1000 };
  return <>
    <div className="gbc-coords-head">
      <span>{t('gbc.coords')}</span>
      <span className="gbc-coords-px">{width} × {height}</span>
    </div>
    <div className="gbc-coords-grid">
      {box.map((value, i) => <label key={i} className="gbc-coord-field">
        <span>{['X1', 'Y1', 'X2', 'Y2'][i]}</span>
        <input type="number" min={0} max={i % 2 ? height : width} step="any" value={draft?.axis === i ? draft.value : value}
          onBlur={() => setDraft(undefined)}
          onChange={e => {
            const input = e.target;
            setDraft({ axis: i, value: input.value });
            if (!input.value || !input.validity.valid) return;
            const next = [...box] as typeof box;
            next[i] = input.valueAsNumber;
            update(withMossBox(doc, index, next));
          }} />
      </label>)}
    </div>
  </>;
}

interface Props {
  path: string;
  filename: string;
  index: number;
  total: number;
  onPrev: () => void;
  onNext: () => void;
  doc: MossDocument;
  update: (next: MossDocument) => void;
  dirty: boolean;
  saving: boolean;
  save: () => void;
  toggleSource: ReactNode;
}

export default function MossTagPanels({ path, filename, index, total, onPrev, onNext, doc, update, dirty, saving, save, toggleSource }: Props) {
  const { t } = useTranslation();
  const row = useFlexRatioResize({ initial: 'items' in doc ? 1.7 : 1, min: 0.5, max: 6 });
  const column = useDragResize({ initial: 260, min: 200, max: 500, direction: -1, storageKey: 'moss_col3w' });
  const [active, setActive] = useState(-1);
  const [hover, setHover] = useState<string | null>(null);
  const selected = useRef<HTMLButtonElement>(null);
  const regions = bboxRegions(doc);
  const layout = 'items' in doc;
  const current = regions[active];
  const mark = !layout && doc.watermark[active];

  useEffect(() => { selected.current?.scrollIntoView({ block: 'nearest' }); }, [active]);

  const add = () => {
    update(addMossRegion(doc));
    setActive(regions.length);
  };
  const remove = () => {
    if (layout) update({ ...doc, items: doc.items.filter((_, i) => i !== active) });
    else update({ ...doc, watermark: doc.watermark.filter((_, i) => i !== active) });
    setActive(-1);
    setHover(null);
  };
  const choose = (i: number, name: string, dot: string, type?: string) => (
    <button type="button" key={i} ref={i === active ? selected : undefined} aria-pressed={active === i} title={name}
      className={`gbc-region-item${active === i ? ' selected' : ''}${hover === String(i) ? ' is-hovered' : ''}`}
      onClick={() => setActive(i)} onMouseEnter={() => setHover(String(i))} onMouseLeave={() => setHover(null)}>
      <span className="gbc-region-dot" style={{ background: dot }} />
      <span className="gbc-region-name">{name}</span>
      {type && <span className="gbc-region-meta">{type}</span>}
    </button>
  );

  return <>
    <div style={{ flex: 1, display: 'flex', flexDirection: 'column', minWidth: 0, overflow: 'hidden' }}>
      <ImagePreviewPane ref={row.beforeRef} path={path} filename={filename} index={index} total={total}
        onPrev={onPrev} onNext={onNext} style={{ flex: row.ratio, minHeight: 100 }}
        regionEditor={{ regions, selectedRegion: current?.id, hoveredRegion: hover, onRegionHover: setHover,
          onRegionSelect: id => setActive(Number(id)), onRegionBoxChange: (id, box) => update(dragMossBox(doc, Number(id), box)) }} />
      <ResizeHandle axis="y" onMouseDown={row.onMouseDown} />
      <div ref={row.afterRef} className="tag-card" style={{ flex: 1, minHeight: 120 }}>
        <TagPanelHeader icon={Sparkles} color="var(--color-accent-primary)" title={layout ? 'MOSS Layout' : 'MOSS Caption'}
          extra={layout && <span className="tag-panel-note">{doc.width} × {doc.height}</span>}>
          <div className="tag-header-actions">
            {toggleSource}
            <PanelSaveButton saving={saving} disabled={!dirty} onClick={save} />
          </div>
        </TagPanelHeader>
        {layout ? <LayoutFields key={active} doc={doc} index={active} update={update} /> : <Captions doc={doc} update={update} />}
      </div>
    </div>
    <ResizeHandle axis="x" onMouseDown={column.onMouseDown} />
    <div className="tag-card" style={{ width: column.size, flexShrink: 0 }}>
      {!layout && <>
        <TagPanelHeader icon={Eye} color="var(--color-accent-primary)" title={t('mossEditor.borders')} />
        <div className="gbc-coords-grid" style={{ padding: '12px 14px', gap: 10, borderBottom: '1px solid var(--color-border)' }}>
          {(['left', 'right', 'up', 'down'] as const).map(edge => (
            <Checkbox key={edge} label={t(`mossEditor.${edge}`)} size={14} style={{ fontSize: 12 }} checked={doc.borders.includes(edge)}
              onChange={() => update({ ...doc, borders: toggleBorder(doc.borders, edge) })} />
          ))}
        </div>
      </>}
      <TagPanelHeader icon={Scan} color="#60a5fa" title={t(layout ? 'gbc.region' : 'mossEditor.watermark')}
        extra={<span className="tag-panel-count">{regions.length}</span>}>
        <div className="tag-header-actions">
          <button type="button" className="btn btn-ghost btn-sm tag-icon-btn" onClick={add}
            title={t('mossEditor.add')} aria-label={t('mossEditor.add')}><Plus size={14} /></button>
          <button type="button" className="btn btn-ghost btn-sm tag-icon-btn" onClick={remove}
            disabled={!current || (layout && regions.length === 1)}
            title={t('mossEditor.remove')} aria-label={t('mossEditor.remove')}><Trash2 size={13} /></button>
        </div>
      </TagPanelHeader>
      <div className="gbc-region-list">
        {layout && choose(-1, t('gbc.wholeImage'), 'var(--color-text-tertiary)')}
        {regions.map((r, i) => choose(i, r.label || t('mossEditor.watermark'), r.color,
          layout ? t(`mossEditor.${doc.items[i].label}`) : undefined))}
        {!regions.length && <span className="tag-panel-note" style={{ padding: '6px 8px' }}>{t('mossEditor.noWatermark')}</span>}
      </div>
      {current && <div className="gbc-inspector-footer">
        {mark && <Description label={t('mossEditor.watermarkText')} value={mark.label} rows={2}
          onChange={label => update({ ...doc, watermark: doc.watermark.map((v, i) => i === active ? { ...v, label } : v) })} />}
        <Coordinates key={active} doc={doc} index={active} update={update} />
      </div>}
    </div>
  </>;
}
