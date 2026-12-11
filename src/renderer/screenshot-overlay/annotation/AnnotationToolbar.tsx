/**
 * WorkBuddy desktop screenshot-editor annotation toolbar.
 *
 * Exact order: rectangle / ellipse / arrow / freedraw / mosaic / text →
 * colour swatch → divider → undo → (optional redo) → cancel → confirm.
 * The overlay owns keyboard shortcuts, selection coordinates and all state;
 * this component is purely presentational.
 */
import { useState, type JSX } from 'react';

import { ANNOTATION_COLORS, type AnnotationTool } from './types';
import './annotation.css';

export interface AnnotationToolbarProps {
  tool: AnnotationTool | null;
  color: string;
  canUndo: boolean;
  canRedo?: boolean;
  onToolChange: (tool: AnnotationTool | null) => void;
  onColorChange: (color: string) => void;
  onUndo: () => void;
  onRedo?: () => void;
  onCancel: () => void;
  onConfirm: () => void;
  /** 工具栏整体禁用（截图加载中/导出中） */
  disabled?: boolean;
}

const TOOL_BUTTONS: ReadonlyArray<{
  tool: AnnotationTool;
  label: string;
  icon: JSX.Element;
}> = [
  {
    tool: 'rectangle',
    label: '矩形标注',
    icon: <rect x="4.5" y="5.5" width="15" height="13" rx="2" />,
  },
  {
    tool: 'ellipse',
    label: '圆形标注',
    icon: <ellipse cx="12" cy="12" rx="8" ry="7.5" />,
  },
  {
    tool: 'arrow',
    label: '箭头标注',
    icon: <path d="M5 19 19 5m-7 0h7v7" />,
  },
  {
    tool: 'freedraw',
    label: '画笔',
    icon: <path d="M4.5 19.5h4L20 8a2.12 2.12 0 0 0-3-3L5.5 16.5v3Zm9.5-12 3 3" />,
  },
  {
    tool: 'mosaic',
    label: '马赛克',
    icon: (
      <>
        <rect x="4" y="4" width="16" height="16" rx="2.5" />
        <rect x="7" y="7" width="4.5" height="4.5" fill="currentColor" stroke="none" />
        <rect x="13" y="13" width="4.5" height="4.5" fill="currentColor" stroke="none" />
      </>
    ),
  },
  {
    tool: 'text',
    label: '文字',
    icon: <path d="M5 5h14M12 5v14m-4 0h8" />,
  },
];

const COLOR_LABELS = ['红色', '黄色', '绿色', '蓝色'] as const;

const ICON_PROPS = {
  className: 'an-icon',
  viewBox: '0 0 24 24',
  stroke: 'currentColor',
  fill: 'none',
  strokeWidth: 1.8,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
  'aria-hidden': true,
};

/**
 * Floating annotation toolbar. The parent overlay decides where it is placed
 * (usually just below the selection rect); this component only renders the
 * capsule and stops pointer events from starting a new region drag.
 */
export function AnnotationToolbar(props: AnnotationToolbarProps): JSX.Element {
  const {
    tool,
    color,
    canUndo,
    canRedo,
    onToolChange,
    onColorChange,
    onUndo,
    onRedo,
    onCancel,
    onConfirm,
    disabled = false,
  } = props;
  const [paletteOpen, setPaletteOpen] = useState(false);

  // Every button stops pointerdown so the overlay never starts a region drag
  // when the user interacts with the toolbar.

  const showPalette = paletteOpen && !disabled;
  const normalizedColor = color.toLowerCase();

  return (
    <div
      className="an-toolbar"
      role="toolbar"
      aria-label="标注工具栏"
      aria-orientation="horizontal"
      data-disabled={disabled ? 'true' : undefined}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
    >
      {TOOL_BUTTONS.map(({ tool: id, label, icon }) => {
        const active = tool === id;
        return (
          <button
            key={id}
            type="button"
            className="an-btn"
            data-tool-active={active ? 'true' : undefined}
            data-tip={label}
            aria-label={label}
            aria-pressed={active}
            disabled={disabled}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={() => onToolChange(active ? null : id)}
          >
            <svg {...ICON_PROPS}>{icon}</svg>
          </button>
        );
      })}

      <div className="an-color-group">
        <button
          type="button"
          className="an-btn an-btn--color"
          data-tip="标注颜色"
          aria-label="标注颜色"
          aria-haspopup="menu"
          aria-expanded={showPalette}
          disabled={disabled}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={() => setPaletteOpen((open) => !open)}
        >
          <span className="an-color-swatch" style={{ backgroundColor: color }} />
          <svg className="an-color-caret" viewBox="0 0 12 12" fill="none" aria-hidden="true">
            <path d="m2.5 4.5 3.5 3 3.5-3" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
        {showPalette && (
          <div className="an-palette" role="menu" aria-label="标注颜色">
            {ANNOTATION_COLORS.map((swatch, index) => {
              const checked = swatch.toLowerCase() === normalizedColor;
              return (
                <button
                  key={swatch}
                  type="button"
                  className="an-swatch"
                  role="menuitemradio"
                  data-color-swatch={swatch}
                  data-tip={COLOR_LABELS[index]}
                  aria-label={COLOR_LABELS[index]}
                  aria-checked={checked}
                  disabled={disabled}
                  onPointerDown={(event) => event.stopPropagation()}
                  onClick={() => {
                    onColorChange(swatch);
                    setPaletteOpen(false);
                  }}
                >
                  <span className="an-swatch__dot" style={{ backgroundColor: swatch }} />
                </button>
              );
            })}
          </div>
        )}
      </div>

      <span className="an-divider" aria-hidden="true" />

      <button
        type="button"
        className="an-btn"
        data-tip="撤销"
        aria-label="撤销"
        disabled={disabled || !canUndo}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={onUndo}
      >
        <svg {...ICON_PROPS}>
          <path d="M9 8 4 12l5 4M4 12h9a5 5 0 0 1 0 10H8" />
        </svg>
      </button>

      {onRedo && (
        <button
          type="button"
          className="an-btn"
          data-tip="重做"
          aria-label="重做"
          disabled={disabled || canRedo === false}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={onRedo}
        >
          <svg {...ICON_PROPS}>
            <path d="m15 8 5 4-5 4m5-4h-9a5 5 0 0 0 0 10h5" />
          </svg>
        </button>
      )}

      <button
        type="button"
        className="an-btn an-btn--cancel"
        data-tip="取消"
        aria-label="取消"
        disabled={disabled}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={onCancel}
      >
        <svg {...ICON_PROPS}>
          <path d="M6 6l12 12M18 6 6 18" />
        </svg>
      </button>

      <button
        type="button"
        className="an-btn an-btn--confirm"
        data-tip="确认"
        aria-label="确认"
        disabled={disabled}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={onConfirm}
      >
        <svg {...ICON_PROPS}>
          <path d="m5 12.5 4.5 4.5L19.5 7" />
        </svg>
      </button>
    </div>
  );
}
