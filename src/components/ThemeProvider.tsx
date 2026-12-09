import { createContext, useContext, useState, useEffect, ReactNode } from 'react';
import { setSystemStatsInterval } from '../hooks/useSystemStats';
import type { UpdateCheckResult } from '../utils/appVersion';

type ThemeMode = 'dark' | 'light' | 'system';

interface AppSettingsContextType {
  mode: ThemeMode;
  resolved: 'dark' | 'light';
  monitorInterval: number;
  setMonitorInterval: (ms: number) => void;
  cycleThemeWithRipple: (x: number, y: number) => void;
  /** 实验性功能：辅助打标是否显示在图片打标标签页中 */
  hybridTaggerEnabled: boolean;
  setHybridTaggerEnabled: (on: boolean) => void;
  /** 实验性功能：GBC 本地模型的 CUDA GPU 加速（TF32 / BF16 / Windows Triton） */
  gbcGpuAccelEnabled: boolean;
  setGbcGpuAccelEnabled: (on: boolean) => void;
  /** 共享版本更新检测结果（侧边栏、首页、设置页同步展示） */
  updateInfo: UpdateCheckResult | null;
  setUpdateInfo: (info: UpdateCheckResult | null) => void;
}

const AppSettingsContext = createContext<AppSettingsContextType>({
  mode: 'light', resolved: 'light',
  monitorInterval: 0, setMonitorInterval: () => {},
  cycleThemeWithRipple: () => {},
  hybridTaggerEnabled: false, setHybridTaggerEnabled: () => {},
  gbcGpuAccelEnabled: false, setGbcGpuAccelEnabled: () => {},
  updateInfo: null, setUpdateInfo: () => {},
});

export function useAppSettings() { return useContext(AppSettingsContext); }

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [mode, setModeRaw] = useState<ThemeMode>(() => {
    return (localStorage.getItem('theme') as ThemeMode) || 'light';
  });

  const [updateInfo, setUpdateInfo] = useState<UpdateCheckResult | null>(null);

  const [monitorInterval, setMonitorIntervalRaw] = useState<number>(() => {
    const saved = localStorage.getItem('monitorInterval');
    return saved ? Number(saved) : 0;
  });

  // 实验性功能开关：默认关闭（测试版功能按需启用）
  const [hybridTaggerEnabled, setHybridTaggerEnabledRaw] = useState<boolean>(() => {
    return localStorage.getItem('hybrid_tagger_enabled') === '1';
  });

  const [gbcGpuAccelEnabled, setGbcGpuAccelEnabledRaw] = useState<boolean>(() => {
    return localStorage.getItem('gbc_gpu_accel_enabled') === '1';
  });

  const [systemDark, setSystemDark] = useState(
    window.matchMedia('(prefers-color-scheme: dark)').matches
  );

  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const handler = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    mq.addEventListener('change', handler);
    return () => mq.removeEventListener('change', handler);
  }, []);

  const setMode = (m: ThemeMode) => {
    setModeRaw(m);
    localStorage.setItem('theme', m);
  };

  const setMonitorInterval = (ms: number) => {
    setMonitorIntervalRaw(ms);
    localStorage.setItem('monitorInterval', String(ms));
  };

  useEffect(() => {
    setSystemStatsInterval(monitorInterval);
  }, [monitorInterval]);

  const setHybridTaggerEnabled = (on: boolean) => {
    setHybridTaggerEnabledRaw(on);
    localStorage.setItem('hybrid_tagger_enabled', on ? '1' : '0');
  };

  const setGbcGpuAccelEnabled = (on: boolean) => {
    setGbcGpuAccelEnabledRaw(on);
    localStorage.setItem('gbc_gpu_accel_enabled', on ? '1' : '0');
  };

  const resolved = mode === 'system' ? (systemDark ? 'dark' : 'light') : mode;

  useEffect(() => {
    const el = document.documentElement;
    el.setAttribute('data-theme', resolved);
  }, [resolved]);

  // 水滴波纹切换主题 (View Transitions API)
  const cycleThemeWithRipple = (x: number, y: number) => {
    const next: Record<string, ThemeMode> = { dark: 'light', light: 'system', system: 'dark' };
    const nextMode = next[mode];
    const nextResolved = nextMode === 'system' ? (systemDark ? 'dark' : 'light') : nextMode;

    if (nextResolved === resolved) {
      setMode(nextMode);
      return;
    }

    const isDarkening = nextResolved === 'dark';
    const maxDist = Math.hypot(
      Math.max(x, window.innerWidth - x),
      Math.max(y, window.innerHeight - y)
    );

    document.documentElement.style.setProperty('--ripple-x', `${x}px`);
    document.documentElement.style.setProperty('--ripple-y', `${y}px`);
    document.documentElement.style.setProperty('--ripple-r', `${maxDist}px`);

    if (!('startViewTransition' in document)) {
      setMode(nextMode);
      return;
    }

    // 标记方向，CSS 会根据这个类来决定动画方向
    document.documentElement.classList.add(isDarkening ? 'theme-darkening' : 'theme-lightening');

    const transition = document.startViewTransition(() => {
      // 回调返回后浏览器即截取新画面，React 的更新未必已提交，所以 data-theme 在这里同步写入
      document.documentElement.setAttribute('data-theme', nextResolved);
      setMode(nextMode);
    });

    transition.finished.then(() => {
      document.documentElement.classList.remove('theme-darkening', 'theme-lightening');
      document.documentElement.style.removeProperty('--ripple-x');
      document.documentElement.style.removeProperty('--ripple-y');
      document.documentElement.style.removeProperty('--ripple-r');
    });
  };

  return (
    <AppSettingsContext.Provider value={{
      mode,
      resolved,
      monitorInterval,
      setMonitorInterval,
      cycleThemeWithRipple,
      hybridTaggerEnabled,
      setHybridTaggerEnabled,
      gbcGpuAccelEnabled,
      setGbcGpuAccelEnabled,
      updateInfo,
      setUpdateInfo,
    }}>
      {children}
    </AppSettingsContext.Provider>
  );
}
