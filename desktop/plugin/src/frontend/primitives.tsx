import { useId, useState, type FormEvent, type ReactNode } from "react";
import { Copy, Eye, EyeOff, LoaderCircle, X } from "lucide-react";
import { formatValue } from "./presentation";
import type { FieldSpec, Values } from "./types";

export function Button({
  children,
  primary,
  danger,
  busy,
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & {
  primary?: boolean;
  danger?: boolean;
  busy?: boolean;
}) {
  return (
    <button
      {...props}
      type={props.type || "button"}
      className={`lm-button ${primary ? "lm-primary" : ""} ${danger ? "lm-danger" : ""} ${props.className || ""}`}
      disabled={props.disabled || busy}
    >
      {busy && <LoaderCircle size={14} className="lm-spin" />}
      {children}
    </button>
  );
}
export function Empty({
  title,
  children,
  action,
}: {
  title: string;
  children?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="lm-empty">
      <div className="lm-empty-mark">◇</div>
      <h3>{title}</h3>
      {children && <p>{children}</p>}
      {action}
    </div>
  );
}
export function Notice({
  children,
  tone = "normal",
}: {
  children: ReactNode;
  tone?: "normal" | "warning" | "error";
}) {
  return (
    <div
      className={`lm-notice lm-notice-${tone}`}
      role={tone === "error" ? "alert" : "status"}
    >
      {children}
    </div>
  );
}
export function Modal({
  title,
  children,
  onClose,
  wide,
}: {
  title: string;
  children: ReactNode;
  onClose: () => void;
  wide?: boolean;
}) {
  const id = useId();
  return (
    <div
      className="lm-modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <section
        className={`lm-modal ${wide ? "lm-modal-wide" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={id}
        onKeyDown={(e) => {
          if (e.key === "Escape") onClose();
        }}
      >
        <header>
          <h2 id={id}>{title}</h2>
          <Button aria-label="关闭" onClick={onClose}>
            <X size={17} />
          </Button>
        </header>
        <div className="lm-modal-body">{children}</div>
      </section>
    </div>
  );
}
export function Field({
  spec,
  value,
  onChange,
  disabled,
}: {
  spec: FieldSpec;
  value: unknown;
  onChange: (value: unknown) => void;
  disabled?: boolean;
}) {
  const id = useId();
  const [show, setShow] = useState(false);
  const secret = spec.secret || spec.type === "password";
  if (spec.type === "boolean" || spec.type === "checkbox")
    return (
      <label className="lm-check" htmlFor={id}>
        <input
          id={id}
          type="checkbox"
          disabled={disabled}
          checked={Boolean(value)}
          onChange={(e) => onChange(e.target.checked)}
        />
        <span>
          {spec.label}
          {spec.hint && <small>{spec.hint}</small>}
        </span>
      </label>
    );
  return (
    <label className="lm-field" htmlFor={id}>
      <span>
        {spec.label}
        {spec.required && <b aria-label="必填"> *</b>}
      </span>
      <div className="lm-input-wrap">
        {spec.options ? (
          <select
            id={id}
            value={String(value ?? "")}
            disabled={disabled}
            onChange={(e) => onChange(e.target.value)}
          >
            {spec.options.map((option) => (
              <option
                key={typeof option === "string" ? option : option.value}
                value={typeof option === "string" ? option : option.value}
              >
                {typeof option === "string" ? option : option.label}
              </option>
            ))}
          </select>
        ) : spec.type === "textarea" ? (
          <textarea
            id={id}
            value={String(value ?? "")}
            disabled={disabled}
            required={spec.required}
            rows={3}
            onChange={(e) => onChange(e.target.value)}
          />
        ) : (
          <input
            id={id}
            autoComplete={secret ? "new-password" : "off"}
            spellCheck={false}
            type={
              secret && !show
                ? "password"
                : spec.type === "number" || spec.type === "integer"
                  ? "number"
                  : "text"
            }
            value={String(value ?? "")}
            disabled={disabled}
            required={spec.required}
            min={spec.minimum}
            max={spec.maximum}
            minLength={spec.min_length}
            maxLength={spec.max_length}
            onChange={(e) =>
              onChange(
                spec.type === "number" || spec.type === "integer"
                  ? e.target.value === ""
                    ? ""
                    : Number(e.target.value)
                  : e.target.value,
              )
            }
          />
        )}
        {secret && (
          <button
            type="button"
            className="lm-reveal"
            aria-label={show ? "隐藏内容" : "显示内容"}
            onClick={() => setShow(!show)}
          >
            {show ? <EyeOff size={15} /> : <Eye size={15} />}
          </button>
        )}
      </div>
      {spec.hint && <small>{spec.hint}</small>}
    </label>
  );
}
export function Fields({
  specs,
  values,
  setValues,
  disabled,
}: {
  specs: FieldSpec[];
  values: Values;
  setValues: (values: Values) => void;
  disabled?: boolean;
}) {
  return (
    <div className="lm-fields">
      {specs.map((spec) => (
        <Field
          key={spec.name}
          spec={spec}
          value={values[spec.name] ?? spec.default ?? ""}
          onChange={(value) => setValues({ ...values, [spec.name]: value })}
          disabled={disabled}
        />
      ))}
    </div>
  );
}
export function defaults(specs: FieldSpec[]): Values {
  return Object.fromEntries(
    specs
      .filter((s) => s.default !== undefined)
      .map((s) => [s.name, s.default]),
  );
}
export function ActionForm({
  title,
  hint,
  fields,
  action,
  onSubmit,
  busy,
  danger,
}: {
  title: string;
  hint?: string;
  fields: FieldSpec[];
  action: string;
  onSubmit: (values: Values) => Promise<void>;
  busy: boolean;
  danger?: boolean;
}) {
  const [values, setValues] = useState<Values>(() => defaults(fields));
  const submit = (event: FormEvent) => {
    event.preventDefault();
    void onSubmit(values);
  };
  return (
    <form className="lm-card" onSubmit={submit}>
      <h3>{title}</h3>
      {hint && <p className="lm-muted">{hint}</p>}
      <Fields
        specs={fields}
        values={values}
        setValues={setValues}
        disabled={busy}
      />
      <div className="lm-actions">
        <Button type="submit" primary={!danger} danger={danger} disabled={busy}>
          {action}
        </Button>
      </div>
    </form>
  );
}
export function DetailRows({
  rows,
  privacy,
  onCopy,
}: {
  rows: Array<[string, unknown]>;
  privacy: boolean;
  onCopy?: (value: string, label: string, rowIndex: number) => void;
}) {
  return (
    <dl className="lm-detail-rows">
      {rows.map(([label, value], index) => (
        <div key={`${label}-${index}`}>
          <dt>{label}</dt>
          <dd>
            <span className={privacy ? "lm-concealed" : ""}>
              {privacy ? "••••••••" : formatValue(value)}
            </span>
            {onCopy && value != null && value !== "" && (
              <button
                type="button"
                aria-label={`复制${label}`}
                title={`复制${label}`}
                onClick={() => onCopy(formatValue(value), label, index)}
              >
                <Copy size={14} />
              </button>
            )}
          </dd>
        </div>
      ))}
    </dl>
  );
}
export function TextOutput({
  value,
  privacy = false,
}: {
  value: unknown;
  privacy?: boolean;
}) {
  return (
    <pre className={`lm-output ${privacy ? "lm-concealed" : ""}`}>
      {privacy ? "内容已隐藏；关闭隐私模式后查看。" : formatValue(value)}
    </pre>
  );
}
