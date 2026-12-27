import { useState, useRef, useEffect, useLayoutEffect, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, Check } from 'lucide-react';
import '../styles/custom-select.css';
import { useTranslation } from 'react-i18next';

interface SelectOption {
  value: string;
  label: string;
  group?: string;
  menuLabel?: string;
}

interface CustomSelectProps {
  value: string;
  options: SelectOption[];
  onChange: (value: string) => void;
  style?: React.CSSProperties;
  /** compact 模式：更小字号/高度 */
  compact?: boolean;
  disabled?: boolean;
  labelledBy?: string;
}

export default function CustomSelect({
  value, options, onChange, style, compact = false, disabled = false, labelledBy,
}: CustomSelectProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const selected = options.find(o => o.value === value);
  const groups = [...new Set(options.flatMap(o => o.group ? [o.group] : []))];
  const [expandedGroup, setExpandedGroup] = useState<string>();
  const grouped = groups.length > 0;
  // 按最大展开高度决定方向，点击类型时保持菜单在输入框的同一侧。
  const rows = grouped ? groups.length + options.filter(o => !o.group).length
    + Math.max(...groups.map(g => options.filter(o => o.group === g).length)) : options.length;
  // 下拉经 portal 渲染到 body（fixed 定位），避免被 overflow 容器裁剪
  const [dropdownPos, setDropdownPos] = useState<{ top?: number; bottom?: number; left: number; width: number; flipUp: boolean } | null>(null);
  const menuVisible = open && !disabled && dropdownPos !== null;

  const updateDropdownPosition = useCallback(() => {
    if (!ref.current) return;
    const rect = ref.current.getBoundingClientRect();
    const dropdownMaxH = Math.min(220, Math.max(rows, 1) * (compact ? 30 : 34) + 12);
    const spaceBelow = window.innerHeight - rect.bottom - 8;
    const flipUp = spaceBelow < dropdownMaxH && rect.top > spaceBelow;
    setDropdownPos({
      top: flipUp ? undefined : rect.bottom + 4,
      bottom: flipUp ? window.innerHeight - rect.top + 4 : undefined,
      left: rect.left,
      width: rect.width,
      flipUp,
    });
  }, [rows, compact]);

  // 打开时计算位置，并跟随滚动/缩放更新
  useLayoutEffect(() => {
    if (!open) return;
    updateDropdownPosition();
    window.addEventListener('scroll', updateDropdownPosition, true);
    window.addEventListener('resize', updateDropdownPosition);
    return () => {
      window.removeEventListener('scroll', updateDropdownPosition, true);
      window.removeEventListener('resize', updateDropdownPosition);
    };
  }, [open, updateDropdownPosition]);

  // 点击外部关闭（下拉已 portal 到 body，需同时排除下拉自身）
  useEffect(() => {
    if (!open) return;
    const handler = (e: MouseEvent) => {
      const target = e.target as Node;
      if (ref.current?.contains(target)) return;
      if (listRef.current?.contains(target)) return;
      setOpen(false);
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [open]);

  // 首次展开要等菜单完成定位后才能找到选中项，手动滚动时不重新定位选中项。
  useLayoutEffect(() => {
    if (!menuVisible) setExpandedGroup(undefined);
    else listRef.current?.querySelector('.cs-option.active')?.scrollIntoView({ block: 'nearest' });
  }, [menuVisible]);

  const handleSelect = useCallback((val: string) => {
    onChange(val);
    setOpen(false);
    if (grouped) ref.current?.focus({ preventScroll: true });
  }, [onChange, grouped]);

  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (disabled) return;
    if (grouped) {
      const menu = listRef.current;
      if (open && (e.key === 'Escape' || e.key === 'Tab')) {
        setOpen(false);
        ref.current?.focus({ preventScroll: true });
        return;
      }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        if (!menu) {
          setOpen(true);
          return;
        }
        const items = Array.from(menu.querySelectorAll<HTMLButtonElement>('.cs-option'));
        const index = items.indexOf(e.target as HTMLButtonElement);
        const step = e.key === 'ArrowUp' ? -1 : 1;
        const next = index < 0 ? (step < 0 ? items.length - 1 : 0) : (index + step + items.length) % items.length;
        items[next].focus();
        return;
      }
      // 分组按钮与子选项使用原生的回车和空格点击行为。
      if (menu?.contains(e.target as Node)) return;
    }
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      setOpen(o => !o);
    } else if (e.key === 'Escape') {
      setOpen(false);
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (options.length === 0) return; // 空列表按方向键会取 options[-1] 抛异常
      const idx = options.findIndex(o => o.value === value);
      const next = e.key === 'ArrowDown'
        ? Math.min(idx + 1, options.length - 1)
        : Math.max(idx - 1, 0);
      onChange(options[next].value);
    }
  }, [disabled, options, value, onChange, grouped, open]);

  const renderOption = (opt: SelectOption) => (
    <button type="button" tabIndex={-1} key={opt.value}
      className={`cs-option ${opt.value === value ? 'active' : ''}`}
      onClick={() => handleSelect(opt.value)}>
      <span className="cs-option-label">{opt.menuLabel ?? opt.label}</span>
      {opt.value === value && <Check className="cs-option-check" />}
    </button>
  );

  return (
    <div
      ref={ref}
      className={`cs-root ${open ? 'cs-open' : ''} ${compact ? 'cs-compact' : ''}`}
      style={style}
      role="button"
      aria-labelledby={labelledBy}
      aria-expanded={open && !disabled}
      aria-disabled={disabled || undefined}
      tabIndex={disabled ? -1 : 0}
      onKeyDown={handleKeyDown}
    >
      <div className="cs-trigger" onClick={() => { if (!disabled) setOpen(o => !o); }}>
        <span className={`cs-value ${!selected && !value ? 'cs-placeholder' : ''}`}>
          {selected ? selected.label : (value || t('common.select'))}
        </span>
        <ChevronDown className={`cs-arrow ${open ? 'cs-arrow-open' : ''}`} />
      </div>

      {menuVisible && createPortal(
        <div
          className={`cs-dropdown ${compact ? 'cs-compact' : ''} ${dropdownPos.flipUp ? 'cs-flip-up' : ''} ${grouped ? 'cs-grouped' : ''}`}
          ref={listRef}
          style={{
            top: dropdownPos.top ?? 'auto',
            bottom: dropdownPos.bottom,
            left: dropdownPos.left,
            width: dropdownPos.width,
          }}
        >
          {grouped ? <>
            {options.filter(o => !o.group).map(renderOption)}
            {groups.map(group => {
              const expanded = group === expandedGroup;
              return (
                <div key={group} className="cs-group">
                  <button type="button" tabIndex={-1} className="cs-option cs-group-toggle"
                    aria-expanded={expanded} onClick={() => setExpandedGroup(expanded ? undefined : group)}>
                    <span className="cs-option-label">{group}</span>
                    <ChevronDown className={`cs-arrow ${expanded ? 'cs-arrow-open' : ''}`} />
                  </button>
                  {expanded && (
                    <div className="cs-group-options">
                      {options.filter(o => o.group === group).map(renderOption)}
                    </div>
                  )}
                </div>
              );
            })}
          </> : options.map(opt => (
            <div key={opt.value} className={`cs-option ${opt.value === value ? 'active' : ''}`}
              onClick={() => handleSelect(opt.value)}>
              <span className="cs-option-label">{opt.label}</span>
              {opt.value === value && <Check className="cs-option-check" />}
            </div>
          ))}
          {options.length === 0 && (
            <div className="cs-empty">{t('common.noOptions')}</div>
          )}
        </div>,
        document.body,
      )}
    </div>
  );
}
