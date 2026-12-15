import {createContext,useContext,useEffect,useState,type ReactNode} from 'react';

export type ThemeMode = 'light' | 'dark' | 'eye';
export const THEME_STORAGE_KEY = 'teammanager:theme:v1';
const MODES: ThemeMode[] = ['light', 'dark', 'eye'];

export const themeLabels: Record<ThemeMode, string> = {
  light: '明亮',
  dark: '暗黑',
  eye: '护眼',
};

export function readTheme(): ThemeMode {
  try {
    const raw = localStorage.getItem(THEME_STORAGE_KEY);
    if (raw && (MODES as string[]).includes(raw)) return raw as ThemeMode;
  } catch {
    /* 隐私模式等场景下 localStorage 不可用，保持默认主题。 */
  }
  return 'light';
}

function themeColor(mode: ThemeMode): string {
  return mode === 'dark' ? '#0f141b' : mode === 'eye' ? '#f6f1e7' : '#f5f7fb';
}

export function applyTheme(mode: ThemeMode): void {
  document.documentElement.dataset.theme = mode;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', themeColor(mode));
  try {
    localStorage.setItem(THEME_STORAGE_KEY, mode);
  } catch {
    /* 仅影响下次记忆，不影响本次生效。 */
  }
}

type ThemeContextValue = { mode: ThemeMode; setMode: (mode: ThemeMode) => void };
export const ThemeContext = createContext<ThemeContextValue>({
  mode: 'light',
  setMode: () => {},
});

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [mode, setMode] = useState<ThemeMode>(() => readTheme());
  useEffect(() => {
    applyTheme(mode);
  }, [mode]);
  return <ThemeContext.Provider value={{ mode, setMode }}>{children}</ThemeContext.Provider>;
}

export function useTheme(): ThemeContextValue {
  return useContext(ThemeContext);
}
