import { clsx } from 'clsx';
import {
  AlertCircle,
  AlertTriangle,
  Check,
  CheckCircle2,
  Clock,
  HardDrive,
  Info,
  RefreshCw,
  WifiOff,
  X,
} from 'lucide-react';
import {
  createContext,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type CSSProperties,
  type HTMLAttributes,
  type InputHTMLAttributes,
  type ReactNode,
  type SelectHTMLAttributes,
} from 'react';

export type QsTheme = 'light' | 'dark' | 'exam-focus' | 'exam-focus-dark';

export interface BrandThemeOverrides {
  readonly primary?: string;
  readonly accent?: string;
}

export interface ThemeContextValue {
  readonly theme: QsTheme;
  readonly setTheme: (theme: QsTheme) => void;
  readonly isExamFocus: boolean;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

export interface ThemeProviderProps {
  readonly children: ReactNode;
  readonly initialTheme?: QsTheme;
  readonly theme?: QsTheme;
  readonly brandOverrides?: BrandThemeOverrides;
  readonly className?: string;
}

export function ThemeProvider({
  children,
  initialTheme = 'light',
  theme: controlledTheme,
  brandOverrides,
  className,
}: ThemeProviderProps) {
  const [uncontrolledTheme, setUncontrolledTheme] = useState<QsTheme>(initialTheme);
  const activeTheme = controlledTheme ?? uncontrolledTheme;
  const isExamFocus = activeTheme === 'exam-focus' || activeTheme === 'exam-focus-dark';

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', activeTheme);
  }, [activeTheme]);

  const style: CSSProperties | undefined =
    !isExamFocus && brandOverrides
      ? ({
          ...(brandOverrides.primary ? { '--qs-brand-primary': brandOverrides.primary } : {}),
          ...(brandOverrides.accent ? { '--qs-brand-accent': brandOverrides.accent } : {}),
        } as CSSProperties)
      : undefined;

  return (
    <ThemeContext.Provider
      value={{
        theme: activeTheme,
        setTheme: setUncontrolledTheme,
        isExamFocus,
      }}
    >
      <div data-theme={activeTheme} className={clsx('qs-theme-root', className)} style={style}>
        {children}
      </div>
    </ThemeContext.Provider>
  );
}

export function useTheme(): ThemeContextValue {
  const ctx = useContext(ThemeContext);
  if (!ctx) {
    throw new Error('useTheme must be used within a ThemeProvider');
  }
  return ctx;
}

export interface SentinelLogoProps {
  readonly size?: number;
  readonly showWordmark?: boolean;
  readonly className?: string;
  readonly title?: string;
}

export function SentinelLogo({
  size = 24,
  showWordmark = true,
  className,
  title = 'QuizSentinel',
}: SentinelLogoProps) {
  return (
    <span className={clsx('qs-logo', className)}>
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        role="img"
        aria-label={showWordmark ? undefined : title}
        aria-hidden={showWordmark ? true : undefined}
      >
        <path
          d="M12 2L4 5.5V11.5C4 16.5 7.4 20.9 12 22C16.6 20.9 20 16.5 20 11.5V5.5L12 2Z"
          stroke="var(--qs-brand-primary)"
          strokeWidth={2}
          strokeLinejoin="round"
        />
        <path
          d="M9 12.2L11.2 14.4L15.5 9.6"
          stroke="var(--qs-brand-accent)"
          strokeWidth={2.2}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
      {showWordmark ? (
        <span className="qs-logo__wordmark">
          <span className="qs-logo__quiz">Quiz</span>
          <strong className="qs-logo__sentinel">Sentinel</strong>
        </span>
      ) : null}
    </span>
  );
}

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';
export type ButtonSize = 'sm' | 'md' | 'exam';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  readonly variant?: ButtonVariant;
  readonly size?: ButtonSize;
  readonly examTarget?: boolean;
  readonly loading?: boolean;
}

export function Button({
  variant = 'primary',
  size = 'md',
  examTarget = false,
  loading = false,
  disabled = false,
  type = 'button',
  className,
  children,
  ...rest
}: ButtonProps) {
  const isDisabled = disabled || loading;
  return (
    <button
      type={type}
      disabled={isDisabled}
      aria-busy={loading || undefined}
      className={clsx(
        'qs-btn',
        `qs-btn--${variant}`,
        `qs-btn--${size}`,
        (examTarget || size === 'exam') && 'qs-exam-target',
        className,
      )}
      {...rest}
    >
      {children}
    </button>
  );
}

export interface InputProps extends InputHTMLAttributes<HTMLInputElement> {
  readonly label: string;
  readonly error?: string;
  readonly hint?: string;
}

export function Input({ label, error, hint, id, className, ...rest }: InputProps) {
  const generatedId = useId();
  const inputId = id ?? generatedId;
  const hintId = `${inputId}-hint`;
  const errorId = `${inputId}-error`;
  const describedBy =
    [hint ? hintId : null, error ? errorId : null].filter(Boolean).join(' ') || undefined;

  return (
    <div className={clsx('qs-field', className)}>
      <label htmlFor={inputId} className="qs-field__label">
        {label}
      </label>
      <input
        id={inputId}
        className={clsx('qs-input', error && 'qs-input--error')}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy}
        {...rest}
      />
      {hint ? (
        <p id={hintId} className="qs-field__hint">
          {hint}
        </p>
      ) : null}
      {error ? (
        <p id={errorId} className="qs-field__error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

export interface SelectOption {
  readonly value: string;
  readonly label: string;
  readonly disabled?: boolean;
}

export interface SelectProps extends SelectHTMLAttributes<HTMLSelectElement> {
  readonly label: string;
  readonly options: readonly SelectOption[];
  readonly error?: string;
  readonly hint?: string;
  readonly placeholder?: string;
}

export function Select({
  label,
  options,
  error,
  hint,
  placeholder,
  id,
  className,
  ...rest
}: SelectProps) {
  const generatedId = useId();
  const selectId = id ?? generatedId;
  const hintId = `${selectId}-hint`;
  const errorId = `${selectId}-error`;
  const describedBy =
    [hint ? hintId : null, error ? errorId : null].filter(Boolean).join(' ') || undefined;

  return (
    <div className={clsx('qs-field', className)}>
      <label htmlFor={selectId} className="qs-field__label">
        {label}
      </label>
      <select
        id={selectId}
        className={clsx('qs-select', error && 'qs-select--error')}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy}
        {...rest}
      >
        {placeholder ? <option value="">{placeholder}</option> : null}
        {options.map((opt) => (
          <option key={opt.value} value={opt.value} disabled={opt.disabled}>
            {opt.label}
          </option>
        ))}
      </select>
      {hint ? (
        <p id={hintId} className="qs-field__hint">
          {hint}
        </p>
      ) : null}
      {error ? (
        <p id={errorId} className="qs-field__error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

export interface CardProps extends HTMLAttributes<HTMLElement> {
  readonly title?: string;
  readonly subtitle?: string;
  readonly actions?: ReactNode;
  readonly as?: 'div' | 'section' | 'article';
}

export function Card({
  title,
  subtitle,
  actions,
  as: Component = 'section',
  className,
  children,
  ...rest
}: CardProps) {
  const hasHeader = Boolean(title || subtitle || actions);
  return (
    <Component className={clsx('qs-card', className)} {...rest}>
      {hasHeader ? (
        <div className="qs-card__header">
          <div className="qs-card__titles">
            {title ? <h3 className="qs-card__title">{title}</h3> : null}
            {subtitle ? <p className="qs-card__subtitle">{subtitle}</p> : null}
          </div>
          {actions ? <div className="qs-card__actions">{actions}</div> : null}
        </div>
      ) : null}
      <div className="qs-card__body">{children}</div>
    </Component>
  );
}

export interface ModalProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly title: string;
  readonly description?: string;
  readonly children: ReactNode;
  readonly footer?: ReactNode;
  readonly closeLabel?: string;
  readonly className?: string;
}

export function Modal({
  open,
  onClose,
  title,
  description,
  children,
  footer,
  closeLabel = 'Close dialog',
  className,
}: ModalProps) {
  const titleId = useId();
  const descriptionId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) {
      return;
    }
    dialogRef.current!.focus();
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [open, onClose]);

  if (!open) {
    return null;
  }

  return (
    <div
      className="qs-modal-backdrop"
      data-testid="qs-modal-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={description ? descriptionId : undefined}
        tabIndex={-1}
        className={clsx('qs-modal', className)}
      >
        <div className="qs-modal__header">
          <div>
            <h2 id={titleId} className="qs-modal__title">
              {title}
            </h2>
            {description ? (
              <p id={descriptionId} className="qs-modal__description">
                {description}
              </p>
            ) : null}
          </div>
          <button
            type="button"
            className="qs-modal__close qs-exam-target"
            aria-label={closeLabel}
            onClick={onClose}
          >
            <X size={18} aria-hidden="true" />
          </button>
        </div>
        <div className="qs-modal__body">{children}</div>
        {footer ? <div className="qs-modal__footer">{footer}</div> : null}
      </div>
    </div>
  );
}

export interface TabItem {
  readonly id: string;
  readonly label: string;
  readonly content: ReactNode;
  readonly disabled?: boolean;
}

export interface TabsProps {
  readonly items: readonly TabItem[];
  readonly activeId?: string;
  readonly defaultActiveId?: string;
  readonly onChange?: (id: string) => void;
  readonly variant?: 'underline' | 'segmented';
  readonly ariaLabel?: string;
  readonly className?: string;
}

export function Tabs({
  items,
  activeId: controlledActiveId,
  defaultActiveId,
  onChange,
  variant = 'underline',
  ariaLabel = 'Tabs',
  className,
}: TabsProps) {
  const baseId = useId();
  const [uncontrolledId, setUncontrolledId] = useState<string>(
    defaultActiveId ?? items[0]?.id ?? '',
  );
  const currentId = controlledActiveId ?? uncontrolledId;
  const activeItem = items.find((item) => item.id === currentId) ?? items[0];

  if (!activeItem) {
    return null;
  }

  const selectTab = (id: string) => {
    setUncontrolledId(id);
    onChange?.(id);
  };

  return (
    <div className={clsx('qs-tabs', `qs-tabs--${variant}`, className)}>
      <div role="tablist" aria-label={ariaLabel} className="qs-tabs__list">
        {items.map((item, idx) => {
          const selected = item.id === activeItem.id;
          return (
            <button
              key={item.id}
              id={`${baseId}-tab-${item.id}`}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-controls={`${baseId}-panel-${item.id}`}
              tabIndex={selected ? 0 : -1}
              disabled={item.disabled}
              className={clsx('qs-tabs__tab', selected && 'qs-tabs__tab--active')}
              onClick={() => selectTab(item.id)}
              onKeyDown={(event) => {
                if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') {
                  return;
                }
                const step = event.key === 'ArrowRight' ? 1 : -1;
                const next = items[(idx + step + items.length) % items.length]!;
                if (!next.disabled) {
                  selectTab(next.id);
                }
              }}
            >
              {item.label}
            </button>
          );
        })}
      </div>
      <div
        id={`${baseId}-panel-${activeItem.id}`}
        role="tabpanel"
        aria-labelledby={`${baseId}-tab-${activeItem.id}`}
        className="qs-tabs__panel"
      >
        {activeItem.content}
      </div>
    </div>
  );
}

export type BadgeTone = 'neutral' | 'primary' | 'accent' | 'success' | 'warning' | 'error' | 'info';

export interface BadgeProps extends HTMLAttributes<HTMLSpanElement> {
  readonly tone?: BadgeTone;
}

export function Badge({ tone = 'neutral', className, children, ...rest }: BadgeProps) {
  return (
    <span className={clsx('qs-badge', `qs-badge--${tone}`, className)} {...rest}>
      {children}
    </span>
  );
}

export type AlertTone = 'info' | 'success' | 'warning' | 'error';

const ALERT_ICONS: Record<AlertTone, typeof Info> = {
  info: Info,
  success: CheckCircle2,
  warning: AlertTriangle,
  error: AlertCircle,
};

export interface AlertProps extends HTMLAttributes<HTMLDivElement> {
  readonly tone?: AlertTone;
  readonly title?: string;
  readonly live?: 'polite' | 'assertive' | 'off';
  readonly onDismiss?: () => void;
}

export function Alert({
  tone = 'info',
  title,
  live,
  onDismiss,
  className,
  children,
  ...rest
}: AlertProps) {
  const Icon = ALERT_ICONS[tone];
  const ariaLive = live ?? (tone === 'error' ? 'assertive' : 'polite');
  return (
    <div
      role={ariaLive === 'assertive' ? 'alert' : 'status'}
      aria-live={ariaLive}
      className={clsx('qs-alert', `qs-alert--${tone}`, className)}
      {...rest}
    >
      <Icon size={18} className="qs-alert__icon" aria-hidden="true" />
      <div className="qs-alert__content">
        {title ? <div className="qs-alert__title">{title}</div> : null}
        <div className="qs-alert__message">{children}</div>
      </div>
      {onDismiss ? (
        <button
          type="button"
          className="qs-alert__dismiss"
          aria-label="Dismiss alert"
          onClick={onDismiss}
        >
          <X size={16} aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
}

export type QuestionPaletteStatus = 'answered' | 'flagged' | 'current' | 'unvisited';

export interface QuestionPaletteItem {
  readonly id: string;
  readonly number: number;
  readonly status: QuestionPaletteStatus;
}

export interface QuestionPaletteProps {
  readonly items: readonly QuestionPaletteItem[];
  readonly onSelect: (questionId: string) => void;
  readonly label?: string;
  readonly showLegend?: boolean;
  readonly className?: string;
}

const PALETTE_STATUS_META: Record<
  QuestionPaletteStatus,
  { readonly symbol: string; readonly label: string; readonly className: string }
> = {
  answered: { symbol: '✓', label: 'Answered', className: 'qs-palette-item--answered' },
  flagged: { symbol: '⚑', label: 'Flagged', className: 'qs-palette-item--flagged' },
  current: { symbol: '●', label: 'Current', className: 'qs-palette-item--current' },
  unvisited: { symbol: '○', label: 'Unvisited', className: 'qs-palette-item--unvisited' },
};

export function QuestionPalette({
  items,
  onSelect,
  label = 'Question navigation',
  showLegend = true,
  className,
}: QuestionPaletteProps) {
  return (
    <nav aria-label={label} className={clsx('qs-palette', className)}>
      <div className="qs-palette__grid">
        {items.map((item) => {
          const meta = PALETTE_STATUS_META[item.status];
          return (
            <button
              key={item.id}
              type="button"
              className={clsx('qs-palette-item', 'qs-exam-target', meta.className)}
              aria-current={item.status === 'current' ? 'step' : undefined}
              aria-label={`Question ${item.number}, ${meta.label}`}
              onClick={() => onSelect(item.id)}
            >
              <span className="qs-palette-item__number">{item.number}</span>
              <span className="qs-palette-item__symbol" aria-hidden="true">
                {meta.symbol}
              </span>
            </button>
          );
        })}
      </div>
      {showLegend ? (
        <ul className="qs-palette__legend" aria-label="Question status legend">
          {(['answered', 'flagged', 'current', 'unvisited'] as const).map((status) => {
            const meta = PALETTE_STATUS_META[status];
            return (
              <li key={status} className="qs-palette__legend-item">
                <span aria-hidden="true">{meta.symbol}</span>
                <span>{meta.label}</span>
              </li>
            );
          })}
        </ul>
      ) : null}
    </nav>
  );
}

export interface TimerPillProps {
  readonly remainingSeconds: number;
  readonly label?: string;
  readonly warningThresholdSec?: number;
  readonly criticalThresholdSec?: number;
  readonly className?: string;
}

function formatDurationClock(totalSeconds: number): string {
  const clamped = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(clamped / 3600);
  const minutes = Math.floor((clamped % 3600) / 60);
  const seconds = clamped % 60;
  return [hours, minutes, seconds].map((part) => String(part).padStart(2, '0')).join(':');
}

export function TimerPill({
  remainingSeconds,
  label = 'Remaining',
  warningThresholdSec = 300,
  criticalThresholdSec = 60,
  className,
}: TimerPillProps) {
  const clamped = Math.max(0, Math.floor(remainingSeconds));
  const tone =
    clamped <= criticalThresholdSec
      ? 'error'
      : clamped <= warningThresholdSec
        ? 'warning'
        : 'neutral';
  const live =
    clamped === warningThresholdSec || clamped === criticalThresholdSec ? 'assertive' : 'off';

  return (
    <div
      role="timer"
      aria-live={live}
      aria-label={`${formatDurationClock(clamped)} ${label}`}
      className={clsx('qs-timer-pill', `qs-timer-pill--${tone}`, className)}
    >
      <Clock size={15} aria-hidden="true" />
      <span className="qs-timer-pill__time">{formatDurationClock(clamped)}</span>
      <span className="qs-timer-pill__label">{label}</span>
    </div>
  );
}

export type SyncStatus = 'saved' | 'saving' | 'offline-buffered' | 'reconnecting' | 'error';

export interface SyncStatusPillProps {
  readonly status: SyncStatus;
  readonly lastSavedLabel?: string;
  readonly bufferedCount?: number;
  readonly className?: string;
}

const SYNC_STATUS_META: Record<
  SyncStatus,
  { readonly label: string; readonly tone: BadgeTone; readonly Icon: typeof Check }
> = {
  saved: { label: 'Saved', tone: 'success', Icon: Check },
  saving: { label: 'Saving...', tone: 'info', Icon: RefreshCw },
  'offline-buffered': { label: 'Offline Buffered', tone: 'warning', Icon: HardDrive },
  reconnecting: { label: 'Reconnecting', tone: 'warning', Icon: WifiOff },
  error: { label: 'Sync Error', tone: 'error', Icon: AlertTriangle },
};

export function SyncStatusPill({
  status,
  lastSavedLabel,
  bufferedCount,
  className,
}: SyncStatusPillProps) {
  const { label, tone, Icon } = SYNC_STATUS_META[status];
  const detail =
    status === 'saved' && lastSavedLabel
      ? `${label} (${lastSavedLabel})`
      : status === 'offline-buffered' && bufferedCount !== undefined
        ? `${label} (${bufferedCount})`
        : label;

  return (
    <span
      role="status"
      aria-live="polite"
      className={clsx('qs-sync-pill', `qs-sync-pill--${tone}`, className)}
    >
      <Icon size={14} aria-hidden="true" />
      <span>{detail}</span>
    </span>
  );
}
