import type {
  InputHTMLAttributes,
  ReactNode,
  SelectHTMLAttributes,
  TextareaHTMLAttributes,
} from "react";

/**
 * Form controls on the tokens (OPS-657): a text field, a select, a textarea
 * and a consent checkbox. Each has a label that stays visible above the
 * control (never a placeholder standing in for one), an optional hint and an
 * error state that is said three ways: `aria-invalid`, a message tied to the
 * control with `aria-describedby`, and a thicker edge, so it never rests on
 * colour alone.
 *
 * They are plain native elements with no state of their own: every other prop
 * (`name`, `ref`, `onChange`, `onBlur`, `autoComplete`...) passes straight to
 * the control, so `register()` from react-hook-form can be spread onto them.
 * They hold no validation, no Turnstile and no words of their own: the lead
 * form keeps all of that (OPS-643 moves it onto these parts).
 */
type Shell = {
  /** Ties the label, the hint and the error to the control. Unique per page. */
  id: string;
  /** The visible label. Put the "*" of a required field in it. */
  label: ReactNode;
  hint?: ReactNode;
  /** When set, the control is marked invalid and this message is shown. */
  error?: ReactNode;
  /** Preview only: shows a state without a pointer or keyboard. */
  forceState?: "hover" | "focus";
};

function describedBy(id: string, hint: ReactNode, error: ReactNode) {
  const ids = [hint ? `${id}-hint` : "", error ? `${id}-error` : ""].filter(
    Boolean,
  );
  return ids.length ? ids.join(" ") : undefined;
}

function controlClass(base: string, forceState?: "hover" | "focus") {
  return forceState ? `${base} is-${forceState}` : base;
}

function Wrap({
  id,
  label,
  hint,
  error,
  children,
}: Shell & { children: ReactNode }) {
  return (
    <div className={error ? "ds-field ds-field--error" : "ds-field"}>
      <label className="ds-field-label" htmlFor={id}>
        {label}
      </label>
      {hint ? (
        <p className="ds-field-hint" id={`${id}-hint`}>
          {hint}
        </p>
      ) : null}
      {children}
      {error ? (
        <p className="ds-field-error" id={`${id}-error`}>
          {error}
        </p>
      ) : null}
    </div>
  );
}

export type TextFieldProps = Shell &
  Omit<InputHTMLAttributes<HTMLInputElement>, "id" | "className">;

/** A one line field: text, tel, email. `type` defaults to text. */
export function TextField({
  id,
  label,
  hint,
  error,
  forceState,
  type = "text",
  ...rest
}: TextFieldProps) {
  return (
    <Wrap id={id} label={label} hint={hint} error={error}>
      <input
        {...rest}
        id={id}
        type={type}
        className={controlClass("ds-input", forceState)}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy(id, hint, error)}
      />
    </Wrap>
  );
}

export type SelectFieldProps = Shell &
  Omit<SelectHTMLAttributes<HTMLSelectElement>, "id" | "className"> & {
    /** `<option>` elements. */
    children: ReactNode;
  };

/** A native select, so the phone's own picker opens. */
export function SelectField({
  id,
  label,
  hint,
  error,
  forceState,
  children,
  ...rest
}: SelectFieldProps) {
  return (
    <Wrap id={id} label={label} hint={hint} error={error}>
      <select
        {...rest}
        id={id}
        className={controlClass("ds-input ds-select", forceState)}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy(id, hint, error)}
      >
        {children}
      </select>
    </Wrap>
  );
}

export type TextareaFieldProps = Shell &
  Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, "id" | "className">;

/** A text area for plain text only. There is no file field in this system. */
export function TextareaField({
  id,
  label,
  hint,
  error,
  forceState,
  rows = 4,
  ...rest
}: TextareaFieldProps) {
  return (
    <Wrap id={id} label={label} hint={hint} error={error}>
      <textarea
        {...rest}
        id={id}
        rows={rows}
        className={controlClass("ds-input ds-textarea", forceState)}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy(id, hint, error)}
      />
    </Wrap>
  );
}

export type ConsentCheckboxProps = {
  id: string;
  /** The consent text, word for word as the caller holds it. */
  children: ReactNode;
  error?: ReactNode;
  forceState?: "hover" | "focus";
} & Omit<
  InputHTMLAttributes<HTMLInputElement>,
  "id" | "className" | "type" | "children" | "defaultChecked" | "checked"
>;

/**
 * A consent checkbox. It cannot be rendered ticked: `checked` and
 * `defaultChecked` are not accepted, so consent is always the visitor's own
 * act. The text is the caller's (`TCPA_CONSENT_TEXT` or the dictionary's
 * `leadForm.consent`), printed as given. The whole row is the tap target.
 */
export function ConsentCheckbox({
  id,
  children,
  error,
  forceState,
  ...rest
}: ConsentCheckboxProps) {
  return (
    <div className={error ? "ds-check ds-check--error" : "ds-check"}>
      <label className="ds-check-row" htmlFor={id}>
        <input
          {...rest}
          id={id}
          type="checkbox"
          className={controlClass("ds-check-input", forceState)}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? `${id}-error` : undefined}
        />
        <span className="ds-check-text">{children}</span>
      </label>
      {error ? (
        <p className="ds-field-error" id={`${id}-error`}>
          {error}
        </p>
      ) : null}
    </div>
  );
}
