import {Dropdown} from 'antd';
import {Leaf, Moon, Sun} from 'lucide-react';
import type {ReactNode} from 'react';
import {themeLabels, useTheme, type ThemeMode} from './theme';

const options: { key: ThemeMode; icon: ReactNode }[] = [
  { key: 'light', icon: <Sun size={15} /> },
  { key: 'dark', icon: <Moon size={15} /> },
  { key: 'eye', icon: <Leaf size={15} /> },
];

export default function ThemeToggle() {
  const { mode, setMode } = useTheme();
  const current = options.find((option) => option.key === mode) ?? options[0];
  return (
    <Dropdown
      trigger={['click']}
      menu={{
        items: options.map((option) => ({
          key: option.key,
          icon: option.icon,
          label: themeLabels[option.key],
        })),
        selectable: true,
        selectedKeys: [mode],
        onClick: ({ key }) => setMode(key as ThemeMode),
      }}
    >
      <button
        type="button"
        className="tm-iconbtn"
        title={`主题：${themeLabels[mode]}（点击切换）`}
        aria-label="主题设置"
      >
        {current.icon}
      </button>
    </Dropdown>
  );
}
