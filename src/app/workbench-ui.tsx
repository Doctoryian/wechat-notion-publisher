"use client";

import { NotebookPen, X, type LucideIcon } from "lucide-react";
import { cloneElement, useEffect, useId, useRef, type ReactElement, type ReactNode, type RefObject } from "react";

export function StudioBrand() {
  return (
    <span className="studio-brand">
      <span className="studio-brand-mark">
        <NotebookPen aria-hidden="true" size={17} />
      </span>
      <span className="studio-brand-text">
        <span>公众号写作工作台</span>
      </span>
    </span>
  );
}

export function Segmented<T extends string>({
  label,
  current,
  onSelect,
  items,
}: {
  label: string;
  current: T;
  onSelect: (item: T) => void;
  items: readonly {
    id: T;
    label: string;
    icon?: LucideIcon;
    controls?: string;
    count?: number;
    testId?: string;
  }[];
}) {
  return (
    <fieldset className="studio-segmented">
      <legend className="sr-only">{label}</legend>
      <div className="studio-segmented-items">
        {items.map(({ id, label: name, icon: Icon, controls, count, testId }) => (
          <button
            key={id}
            type="button"
            data-testid={testId}
            aria-pressed={id === current}
            aria-controls={controls}
            onClick={() => onSelect(id)}
          >
            {Icon && <Icon aria-hidden="true" size={14} />}
            {name}
            {count ? <span className="studio-counter">{count}</span> : null}
          </button>
        ))}
      </div>
    </fieldset>
  );
}

export function EmptyState({
  icon: Icon,
  title,
  children,
}: {
  icon: LucideIcon;
  title: string;
  children?: ReactNode;
}) {
  return (
    <div className="studio-empty">
      <span aria-hidden="true">
        <Icon size={20} />
      </span>
      <strong>{title}</strong>
      {children && <div>{children}</div>}
    </div>
  );
}

export function StudioField({
  label,
  children,
  help,
}: {
  label: string;
  children: ReactElement<{ id?: string; "aria-describedby"?: string }>;
  help?: string;
}) {
  const generatedId = useId();
  const id = children.props.id ?? generatedId;
  const helpId = help ? `${id}-help` : undefined;
  const describedBy = [children.props["aria-describedby"], helpId].filter(Boolean).join(" ");
  return (
    <div className="studio-field">
      <label htmlFor={id}>{label}</label>
      {cloneElement(children, { id, "aria-describedby": describedBy || undefined })}
      {help && <small id={helpId}>{help}</small>}
    </div>
  );
}

export function StudioDialog({
  title,
  eyebrow,
  busy = false,
  returnFocusRef,
  fallbackFocusRef,
  onDismiss,
  children,
}: {
  title: string;
  eyebrow: string;
  busy?: boolean;
  returnFocusRef?: RefObject<HTMLElement | null>;
  fallbackFocusRef?: RefObject<HTMLElement | null>;
  onDismiss: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    const previouslyFocused = returnFocusRef?.current ?? document.activeElement;
    const fallbackTarget = fallbackFocusRef?.current;
    dialog.showModal();
    dialog.querySelector<HTMLButtonElement>("[data-dialog-focus]")?.focus();
    return () => {
      dialog.close();
      if (previouslyFocused instanceof HTMLElement && previouslyFocused.isConnected) {
        previouslyFocused.focus({ preventScroll: true });
      }
      if (
        fallbackTarget?.isConnected &&
        (!previouslyFocused?.isConnected || document.activeElement !== previouslyFocused)
      ) {
        fallbackTarget.focus({ preventScroll: true });
      }
    };
  }, [returnFocusRef, fallbackFocusRef]);

  return (
    <dialog
      ref={ref}
      className="studio-dialog"
      aria-labelledby={titleId}
      aria-busy={busy}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onDismiss();
      }}
    >
      <div className="studio-dialog-head">
        <div>
          <div className="studio-kicker">{eyebrow}</div>
          <h2 id={titleId}>{title}</h2>
        </div>
        <button
          type="button"
          data-dialog-focus
          className="studio-button studio-icon-button"
          onClick={onDismiss}
          disabled={busy}
          aria-label="关闭对话框"
        >
          <X size={17} aria-hidden="true" />
        </button>
      </div>
      {children}
    </dialog>
  );
}
