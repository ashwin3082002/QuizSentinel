import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  Alert,
  Badge,
  Button,
  Card,
  Input,
  Modal,
  QuestionPalette,
  Select,
  SentinelLogo,
  SyncStatusPill,
  Tabs,
  ThemeProvider,
  TimerPill,
  useTheme,
} from '@quizsentinel/ui';

afterEach(() => {
  cleanup();
});

function ThemeProbe() {
  const { theme, setTheme, isExamFocus } = useTheme();
  return (
    <div>
      <span data-testid="theme-val">{theme}</span>
      <span data-testid="exam-focus-flag">{String(isExamFocus)}</span>
      <button type="button" onClick={() => setTheme('exam-focus')}>
        Switch Exam
      </button>
      <button type="button" onClick={() => setTheme('exam-focus-dark')}>
        Switch Exam Dark
      </button>
    </div>
  );
}

describe('packages/ui ThemeProvider and useTheme', () => {
  it('throws when useTheme is called outside ThemeProvider', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => render(<ThemeProbe />)).toThrow('useTheme must be used within a ThemeProvider');
    spy.mockRestore();
  });

  it('supports uncontrolled theme switching and brandOverrides only outside exam-focus', () => {
    const { container, rerender } = render(
      <ThemeProvider brandOverrides={{ primary: '#123456', accent: '#654321' }}>
        <ThemeProbe />
      </ThemeProvider>,
    );

    expect(screen.getByTestId('theme-val')).toHaveTextContent('light');
    expect(screen.getByTestId('exam-focus-flag')).toHaveTextContent('false');
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');

    const root = container.querySelector('.qs-theme-root') as HTMLElement;
    expect(root.style.getPropertyValue('--qs-brand-primary')).toBe('#123456');
    expect(root.style.getPropertyValue('--qs-brand-accent')).toBe('#654321');

    fireEvent.click(screen.getByText('Switch Exam'));
    expect(screen.getByTestId('theme-val')).toHaveTextContent('exam-focus');
    expect(screen.getByTestId('exam-focus-flag')).toHaveTextContent('true');
    expect(root.style.getPropertyValue('--qs-brand-primary')).toBe('');

    fireEvent.click(screen.getByText('Switch Exam Dark'));
    expect(screen.getByTestId('theme-val')).toHaveTextContent('exam-focus-dark');
    expect(screen.getByTestId('exam-focus-flag')).toHaveTextContent('true');

    rerender(
      <ThemeProvider theme="dark" brandOverrides={{}}>
        <ThemeProbe />
      </ThemeProvider>,
    );
    expect(screen.getByTestId('theme-val')).toHaveTextContent('dark');
    expect(root.style.getPropertyValue('--qs-brand-primary')).toBe('');

    rerender(
      <ThemeProvider theme="light">
        <ThemeProbe />
      </ThemeProvider>,
    );
    expect(screen.getByTestId('theme-val')).toHaveTextContent('light');
  });
});

describe('SentinelLogo & Button', () => {
  it('renders logo with and without wordmark', () => {
    const { rerender } = render(<SentinelLogo />);
    expect(screen.getByText('Quiz')).toBeInTheDocument();
    expect(screen.getByText('Sentinel')).toBeInTheDocument();

    rerender(<SentinelLogo size={32} showWordmark={false} title="Brand Icon" />);
    expect(screen.queryByText('Quiz')).not.toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'Brand Icon' })).toHaveAttribute('width', '32');
  });

  it('renders Button variants, sizes, examTarget, disabled and loading states', () => {
    const { rerender } = render(<Button>Save</Button>);
    const btn = screen.getByRole('button', { name: 'Save' });
    expect(btn).toHaveClass('qs-btn--primary', 'qs-btn--md');
    expect(btn).not.toBeDisabled();

    rerender(
      <Button variant="danger" size="exam" loading>
        Submitting
      </Button>,
    );
    expect(btn).toBeDisabled();
    expect(btn).toHaveAttribute('aria-busy', 'true');
    expect(btn).toHaveClass('qs-btn--danger', 'qs-btn--exam', 'qs-exam-target');

    rerender(
      <Button variant="secondary" size="sm" examTarget disabled>
        Disabled
      </Button>,
    );
    expect(btn).toBeDisabled();
    expect(btn).not.toHaveAttribute('aria-busy');
    expect(btn).toHaveClass('qs-exam-target');
  });
});

describe('Input, Select & Card', () => {
  it('wires accessible labels, hints, errors, and custom vs generated IDs', () => {
    const { rerender } = render(<Input label="Email" />);
    const input = screen.getByLabelText('Email');
    expect(input).not.toHaveAttribute('aria-invalid');
    expect(input).not.toHaveAttribute('aria-describedby');

    rerender(<Input id="custom-email" label="Email" hint="Work email" error="Required" />);
    expect(input).toHaveAttribute('id', 'custom-email');
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(input).toHaveAttribute('aria-describedby', 'custom-email-hint custom-email-error');
    expect(screen.getByRole('alert')).toHaveTextContent('Required');
  });

  it('renders Select with placeholder, disabled options, hints and errors', () => {
    const options = [
      { value: 'a', label: 'Alpha' },
      { value: 'b', label: 'Beta', disabled: true },
    ];
    const { rerender } = render(<Select label="Role" options={options} />);
    const select = screen.getByLabelText('Role');
    expect(select).not.toHaveAttribute('aria-invalid');
    expect(select).not.toHaveAttribute('aria-describedby');

    rerender(
      <Select
        id="role-sel"
        label="Role"
        placeholder="Choose one"
        options={options}
        hint="Pick role"
        error="Invalid role"
      />,
    );
    expect(screen.getByRole('option', { name: 'Choose one' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Beta' })).toBeDisabled();
    expect(select).toHaveAttribute('aria-describedby', 'role-sel-hint role-sel-error');
    expect(screen.getByRole('alert')).toHaveTextContent('Invalid role');
  });

  it('renders Card with and without header fields', () => {
    const { rerender } = render(<Card>Plain Body</Card>);
    expect(screen.getByText('Plain Body')).toBeInTheDocument();
    expect(screen.queryByRole('heading')).not.toBeInTheDocument();

    rerender(
      <Card as="article" title="Metrics" subtitle="Live" actions={<button type="button">Go</button>}>
        Body Content
      </Card>,
    );
    expect(screen.getByRole('heading', { name: 'Metrics' })).toBeInTheDocument();
    expect(screen.getByText('Live')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Go' })).toBeInTheDocument();

    rerender(<Card title="OnlyTitle">Body</Card>);
    expect(screen.getByRole('heading', { name: 'OnlyTitle' })).toBeInTheDocument();

    rerender(<Card actions={<span>ActionOnly</span>}>Body</Card>);
    expect(screen.getByText('ActionOnly')).toBeInTheDocument();
  });
});

describe('Modal, Tabs, Badge & Alert', () => {
  it('opens, focuses, handles Escape, backdrop click, close button, and closed state', () => {
    const onClose = vi.fn();
    const { rerender } = render(
      <Modal open={false} onClose={onClose} title="Hidden">
        Content
      </Modal>,
    );
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    rerender(
      <Modal
        open
        onClose={onClose}
        title="Confirm Submit"
        description="Cannot be undone"
        footer={<Button>Confirm</Button>}
      >
        Are you sure?
      </Modal>,
    );
    const dialog = screen.getByRole('dialog', { name: 'Confirm Submit' });
    expect(dialog).toHaveFocus();
    expect(dialog).toHaveAttribute('aria-describedby');

    // Click inside dialog should not close
    fireEvent.click(dialog);
    expect(onClose).not.toHaveBeenCalled();

    // Non-Escape key should not close
    fireEvent.keyDown(document, { key: 'Enter' });
    expect(onClose).not.toHaveBeenCalled();

    // Escape closes
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);

    // Backdrop click closes
    fireEvent.click(screen.getByTestId('qs-modal-backdrop'));
    expect(onClose).toHaveBeenCalledTimes(2);

    // Close button closes
    fireEvent.click(screen.getByRole('button', { name: 'Close dialog' }));
    expect(onClose).toHaveBeenCalledTimes(3);

    // Without description/footer
    rerender(
      <Modal open onClose={onClose} title="Simple">
        Simple body
      </Modal>,
    );
    expect(screen.getByRole('dialog')).not.toHaveAttribute('aria-describedby');
  });

  it('handles Tabs empty, uncontrolled, controlled, keyboard navigation, and disabled items', () => {
    const { rerender } = render(<Tabs items={[]} />);
    expect(screen.queryByRole('tablist')).not.toBeInTheDocument();

    const onChange = vi.fn();
    const items = [
      { id: 'one', label: 'One', content: <div>Panel One</div> },
      { id: 'two', label: 'Two', content: <div>Panel Two</div>, disabled: true },
      { id: 'three', label: 'Three', content: <div>Panel Three</div> },
    ];

    rerender(<Tabs items={items} variant="segmented" onChange={onChange} />);
    expect(screen.getByText('Panel One')).toBeInTheDocument();

    const tabOne = screen.getByRole('tab', { name: 'One' });
    const tabThree = screen.getByRole('tab', { name: 'Three' });

    // Non-arrow key ignored
    fireEvent.keyDown(tabOne, { key: 'Enter' });
    expect(onChange).not.toHaveBeenCalled();

    // ArrowRight hits disabled tab 'two' -> does not select
    fireEvent.keyDown(tabOne, { key: 'ArrowRight' });
    expect(onChange).not.toHaveBeenCalled();

    // ArrowLeft wraps to 'three'
    fireEvent.keyDown(tabOne, { key: 'ArrowLeft' });
    expect(onChange).toHaveBeenCalledWith('three');
    expect(screen.getByText('Panel Three')).toBeInTheDocument();

    // Click back to 'one'
    fireEvent.click(tabOne);
    expect(onChange).toHaveBeenCalledWith('one');

    // Controlled with unknown activeId falls back to items[0], without onChange
    rerender(<Tabs items={items} activeId="missing" defaultActiveId="three" />);
    expect(screen.getByText('Panel One')).toBeInTheDocument();
    fireEvent.click(tabThree);
  });

  it('renders Badge and Alert tones, live regions, titles, and dismiss', () => {
    const onDismiss = vi.fn();
    const { rerender } = render(<Badge>Default</Badge>);
    expect(screen.getByText('Default')).toHaveClass('qs-badge--neutral');

    rerender(<Badge tone="success">OK</Badge>);
    expect(screen.getByText('OK')).toHaveClass('qs-badge--success');

    rerender(<Alert>Notice</Alert>);
    expect(screen.getByRole('status')).toHaveAttribute('aria-live', 'polite');

    rerender(
      <Alert tone="error" title="Failed" onDismiss={onDismiss}>
        Server error
      </Alert>,
    );
    expect(screen.getByRole('alert')).toHaveAttribute('aria-live', 'assertive');
    expect(screen.getByText('Failed')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss alert' }));
    expect(onDismiss).toHaveBeenCalledTimes(1);

    rerender(
      <Alert tone="warning" live="off">
        Quiet warning
      </Alert>,
    );
    expect(screen.getByRole('status')).toHaveAttribute('aria-live', 'off');
  });
});

describe('QuestionPalette, TimerPill & SyncStatusPill', () => {
  it('renders QuestionPalette statuses, symbols, legend toggle, and click callbacks', () => {
    const onSelect = vi.fn();
    const items = [
      { id: 'q1', number: 1, status: 'answered' as const },
      { id: 'q2', number: 2, status: 'flagged' as const },
      { id: 'q3', number: 3, status: 'current' as const },
      { id: 'q4', number: 4, status: 'unvisited' as const },
    ];
    const { rerender } = render(<QuestionPalette items={items} onSelect={onSelect} />);

    expect(screen.getByRole('list', { name: 'Question status legend' })).toBeInTheDocument();
    const q3 = screen.getByRole('button', { name: 'Question 3, Current' });
    expect(q3).toHaveAttribute('aria-current', 'step');
    fireEvent.click(q3);
    expect(onSelect).toHaveBeenCalledWith('q3');

    rerender(<QuestionPalette items={items} onSelect={onSelect} showLegend={false} />);
    expect(screen.queryByRole('list', { name: 'Question status legend' })).not.toBeInTheDocument();
  });

  it('renders TimerPill tones, thresholds, clamping, and assertive announcements', () => {
    const { rerender } = render(<TimerPill remainingSeconds={3661} />);
    let timer = screen.getByRole('timer');
    expect(timer).toHaveClass('qs-timer-pill--neutral');
    expect(timer).toHaveAttribute('aria-live', 'off');
    expect(timer).toHaveTextContent('01:01:01');

    rerender(<TimerPill remainingSeconds={300} />);
    timer = screen.getByRole('timer');
    expect(timer).toHaveClass('qs-timer-pill--warning');
    expect(timer).toHaveAttribute('aria-live', 'assertive');

    rerender(<TimerPill remainingSeconds={60} />);
    timer = screen.getByRole('timer');
    expect(timer).toHaveClass('qs-timer-pill--error');
    expect(timer).toHaveAttribute('aria-live', 'assertive');

    rerender(<TimerPill remainingSeconds={-10} />);
    expect(screen.getByRole('timer')).toHaveTextContent('00:00:00');
  });

  it('renders all SyncStatusPill states with and without detail labels', () => {
    const { rerender } = render(<SyncStatusPill status="saved" lastSavedLabel="14:22" />);
    expect(screen.getByRole('status')).toHaveTextContent('Saved (14:22)');

    rerender(<SyncStatusPill status="saved" />);
    expect(screen.getByRole('status')).toHaveTextContent('Saved');

    rerender(<SyncStatusPill status="saving" />);
    expect(screen.getByRole('status')).toHaveTextContent('Saving...');

    rerender(<SyncStatusPill status="offline-buffered" bufferedCount={3} />);
    expect(screen.getByRole('status')).toHaveTextContent('Offline Buffered (3)');

    rerender(<SyncStatusPill status="offline-buffered" />);
    expect(screen.getByRole('status')).toHaveTextContent('Offline Buffered');

    rerender(<SyncStatusPill status="reconnecting" />);
    expect(screen.getByRole('status')).toHaveTextContent('Reconnecting');

    rerender(<SyncStatusPill status="error" />);
    expect(screen.getByRole('status')).toHaveTextContent('Sync Error');
  });
});
