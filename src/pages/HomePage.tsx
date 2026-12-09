import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import {
  Tags,
  List,
  Settings,
} from 'lucide-react';
import { useAppSettings } from '../components/ThemeProvider';
import { useTaskList } from '../components/TaskContext';
import { PurinBrandIcon, DomainArtIcon } from '../components/PurinBrandIcon';
import useSystemStats, { getUsageColor } from '../hooks/useSystemStats';
import { packageAppVersion } from '../utils/appVersion';
import { openExternalUrl } from '../utils/tauriRuntime';
import { routeSectionMap, TASK_ROUTE_MAP } from '../appRegistry';
import { getQuickTools, loadToolUsage, TOOL_USAGE_UPDATED_EVENT } from '../utils/toolUsage';
import '../styles/home.css';

const SECTION_STYLE = {
  preprocess: { color: 'var(--dom-pre)', bg: 'var(--dom-pre-bg)' },
  dataset: { color: 'var(--dom-dat)', bg: 'var(--dom-dat-bg)' },
  advanced: { color: 'var(--dom-adv)', bg: 'var(--dom-adv-bg)' },
} as const;

export default function HomePage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { updateInfo } = useAppSettings();
  const tasks = useTaskList();
  const stats = useSystemStats();
  const [jelly, setJelly] = useState(false);
  const [toolUsage, setToolUsage] = useState(() => loadToolUsage());
  const jellyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    const syncUsage = () => setToolUsage(loadToolUsage());
    window.addEventListener(TOOL_USAGE_UPDATED_EVENT, syncUsage);
    return () => {
      window.removeEventListener(TOOL_USAGE_UPDATED_EVENT, syncUsage);
      if (jellyTimerRef.current !== null) window.clearTimeout(jellyTimerRef.current);
    };
  }, []);

  const runningTasks = tasks.filter(task => task.status === 'running');

  const triggerJelly = () => {
    if (jellyTimerRef.current !== null) window.clearTimeout(jellyTimerRef.current);
    setJelly(false);
    requestAnimationFrame(() => {
      setJelly(true);
      jellyTimerRef.current = window.setTimeout(() => {
        setJelly(false);
        jellyTimerRef.current = null;
      }, 520);
    });
  };

  const domains: {
    key: 'preprocess' | 'dataset' | 'advanced';
    title: string;
    desc: string;
    path: string;
  }[] = [
    {
      key: 'preprocess',
      title: t('sidebar.sectionPreprocess'),
      desc: t('home.preprocessDesc'),
      path: '/crop',
    },
    {
      key: 'dataset',
      title: t('sidebar.sectionDataset'),
      desc: t('home.datasetDesc'),
      path: '/tagger',
    },
    {
      key: 'advanced',
      title: t('sidebar.sectionAdvanced'),
      desc: t('home.advancedDesc'),
      path: '/bucket-preview',
    },
  ];

  const quickTools = getQuickTools(toolUsage, 6).map((page) => {
    const palette = SECTION_STYLE[page.section ?? 'preprocess'];
    return {
      path: page.path,
      label: t(page.i18nKey),
      section: t(routeSectionMap[page.path] ?? 'sidebar.sectionPreprocess'),
      Icon: page.icon,
      color: palette.color,
      bg: palette.bg,
    };
  });

  return (
    <div className="page">
      <div className="home-wrap">
        {/* Hero */}
        <section className="home-hero">
          <div className="home-hero-left">
            <button
              type="button"
              className={`home-logo-btn ${jelly ? 'is-jelly' : ''}`}
              onClick={triggerJelly}
              title="PurinBox"
              aria-label="PurinBox"
            >
              <PurinBrandIcon size={62} />
            </button>
            <div className="home-hero-meta">
              <div className="home-title-row">
                <h1 className="home-title">PurinBox</h1>
                <span className="home-version-pill">v{packageAppVersion}</span>
                {updateInfo?.has_update && (
                  <button
                    type="button"
                    className="home-update-pill"
                    title={t('sidebar.newVersion', { version: updateInfo.latest_version })}
                    onClick={() => {
                      if (updateInfo.release_url) void openExternalUrl(updateInfo.release_url);
                      else navigate('/settings');
                    }}
                  >
                    <span className="home-update-dot" />
                    <span>{t('home.updatePill', { version: updateInfo.latest_version })} ↗</span>
                  </button>
                )}
              </div>
              <p className="home-tagline">{t('home.tagline')}</p>
            </div>
          </div>

          <div className="home-hero-actions">
            <button type="button" className="btn btn-primary" onClick={() => navigate('/tagger')}>
              <Tags />
              {t('sidebar.tagger')}
            </button>
            <button type="button" className="btn btn-secondary" onClick={() => navigate('/tag-manager')}>
              <List />
              {t('sidebar.tagManager')}
            </button>
          </div>
        </section>

        {/* 3 Core Feature Domains with Bespoke Ceramic Icons */}
        <section className="home-domains">
          {domains.map((dom, idx) => (
            <button
              key={dom.key}
              type="button"
              className="home-domain-card"
              style={{ '--d': `${45 + idx * 45}ms` } as CSSProperties}
              onClick={() => navigate(dom.path)}
            >
              <div className="home-domain-top">
                <DomainArtIcon domain={dom.key} />
              </div>
              <div>
                <div className="home-domain-title">{dom.title}</div>
                <div className="home-domain-desc">{dom.desc}</div>
              </div>
            </button>
          ))}
        </section>

        {/* Quick Tools + Live Task & System Status */}
        <section className="home-lower">
          <div className="home-card" style={{ '--d': '180ms' } as CSSProperties}>
            <div className="home-card-head">
              <span className="home-card-title">{t('home.quickTools')}</span>
              <button type="button" className="home-sys-link" onClick={() => navigate('/settings')}>
                {t('sidebar.settings')}
              </button>
            </div>
            <div className="home-quick-grid">
              {quickTools.map((tool) => (
                <button
                  key={tool.path}
                  type="button"
                  className="home-quick-item"
                  onClick={() => navigate(tool.path)}
                >
                  <span className="home-quick-icon" style={{ background: tool.bg, color: tool.color }}>
                    <tool.Icon />
                  </span>
                  <div style={{ minWidth: 0 }}>
                    <div className="home-quick-label">{tool.label}</div>
                    <div className="home-quick-section">{tool.section}</div>
                  </div>
                </button>
              ))}
            </div>
          </div>

          <div className="home-card" style={{ '--d': '220ms' } as CSSProperties}>
            <div className="home-card-head">
              <span className="home-card-title">{t('home.taskOverview')}</span>
              <span
                className="home-card-meta"
                style={{ color: runningTasks.length > 0 ? 'var(--color-success)' : 'var(--color-text-tertiary)' }}
              >
                {runningTasks.length > 0
                  ? t('home.runningSummary', { count: runningTasks.length })
                  : t('home.idleSummary')}
              </span>
            </div>

            {tasks.length > 0 ? (
              <div className="home-task-list">
                {tasks.slice(0, 3).map((task) => {
                  const pct = task.total > 0 ? Math.min(100, Math.round((task.current / task.total) * 100)) : 0;
                  const route = TASK_ROUTE_MAP[task.id];
                  return (
                    <button
                      key={task.id}
                      type="button"
                      className="home-task-row"
                      onClick={() => route && navigate(route)}
                    >
                      <div className="home-task-top">
                        <span className="home-task-name">{task.name}</span>
                        <span style={{ fontFamily: 'var(--font-mono)', fontWeight: 700, color: 'var(--color-accent-primary)' }}>
                          {task.status === 'running' && task.total > 0 ? `${pct}%` : task.status}
                        </span>
                      </div>
                      {task.status === 'running' && task.total > 0 && (
                        <div className="home-task-bar">
                          <div className="home-task-fill" style={{ width: `${pct}%` }} />
                        </div>
                      )}
                      {task.message && (
                        <span style={{ fontSize: 10.5, color: 'var(--color-text-tertiary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {task.message}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            ) : (
              <div className="home-empty-hint">{t('home.noTasksHint')}</div>
            )}

            <div className="home-sys-strip">
              {stats ? (
                <div className="home-sys-metrics">
                  <span>CPU <strong style={{ color: getUsageColor(stats.cpu_usage) }}>{stats.cpu_usage.toFixed(0)}%</strong></span>
                  <span>RAM <strong style={{ color: getUsageColor(stats.memory_percent) }}>{stats.memory_percent.toFixed(0)}%</strong></span>
                  {stats.gpu_usage >= 0 && (
                    <span>GPU <strong style={{ color: getUsageColor(stats.gpu_usage) }}>{stats.gpu_usage.toFixed(0)}%</strong></span>
                  )}
                </div>
              ) : (
                <span>{t('home.monitorOffHint')}</span>
              )}
              <button
                type="button"
                className="home-sys-link"
                style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
                onClick={() => navigate('/settings')}
              >
                <Settings size={12} />
                {t('home.openSettings')}
              </button>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
