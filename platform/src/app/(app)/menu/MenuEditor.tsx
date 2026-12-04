"use client";
// Options menu editor: greeting, "talk to a person" label and a tree of options (max 3 levels x 9 options). The
// tester on the side runs the same menuStep the engine runs, so what you try here is what your customer gets.
import { useState, useTransition } from "react";
import { Button, Card, Field, inputCls } from "@/components/ui";
import { useT } from "@/lib/i18n-client";
import { menuDict } from "@/lib/menu/dict";
import { MENU_ANSWER_MAX, MENU_LABEL_MAX, MENU_MAX_DEPTH, MENU_MAX_OPTIONS, MENU_TEXT_MAX, type Menu, type MenuOption } from "@/lib/menu/types";
import { menuStep } from "@/lib/menu/step";
import { saveMenuAction } from "./actions";

type Path = number[];
const newId = () => `o${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.slice(0, 24);

/** Applies `fn` to the option list at `parent` (indexes from the root). */
function atList(list: MenuOption[], parent: Path, fn: (l: MenuOption[]) => MenuOption[]): MenuOption[] {
  if (parent.length === 0) return fn(list);
  const [i, ...rest] = parent;
  return list.map((o, j) => (j === i ? { ...o, options: atList(o.options, rest, fn) } : o));
}

export function MenuEditor({ initial, lang }: { initial: Menu; lang: "es" | "en" }) {
  const t = useT(menuDict);
  const [menu, setMenu] = useState<Menu>(initial);
  const [savedJson, setSavedJson] = useState(() => JSON.stringify(initial));
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, start] = useTransition();
  const dirty = JSON.stringify(menu) !== savedJson;

  const setOptions = (parent: Path, fn: (l: MenuOption[]) => MenuOption[]) => { setMsg(null); setMenu((m) => ({ ...m, options: atList(m.options, parent, fn) })); };
  const patch = (path: Path, p: Partial<MenuOption>) => setOptions(path.slice(0, -1), (l) => l.map((o, j) => (j === path[path.length - 1] ? { ...o, ...p } : o)));
  const add = (parent: Path) => setOptions(parent, (l) => (l.length >= MENU_MAX_OPTIONS ? l : [...l, { id: newId(), label: "", answer: "", options: [] }]));
  const remove = (path: Path) => setOptions(path.slice(0, -1), (l) => l.filter((_, j) => j !== path[path.length - 1]));
  const move = (path: Path, d: -1 | 1) => setOptions(path.slice(0, -1), (l) => {
    const i = path[path.length - 1], k = i + d;
    if (k < 0 || k >= l.length) return l;
    const c = [...l]; [c[i], c[k]] = [c[k], c[i]]; return c;
  });

  function save() {
    setMsg(null);
    start(async () => {
      let r;
      try { r = await saveMenuAction(menu); } catch { r = { ok: false as const, error: "failed" as const }; }
      if (r.ok) { setMenu(r.menu); setSavedJson(JSON.stringify(r.menu)); setMsg({ ok: true, text: t("saved") }); }
      else setMsg({ ok: false, text: t(r.error) });
    });
  }

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_22rem]">
      <form onSubmit={(e) => { e.preventDefault(); if (!pending) save(); }} className="space-y-6">
        <Card>
          <div className="space-y-4">
            <Field label={t("greeting")} hint={t("greeting.hint")}>
              <textarea className={`${inputCls} min-h-20`} value={menu.greeting} maxLength={MENU_TEXT_MAX}
                onChange={(e) => { setMsg(null); setMenu({ ...menu, greeting: e.target.value }); }} />
            </Field>
            <Field label={t("handoff")} hint={t("handoff.hint")}>
              <input className={inputCls} value={menu.handoffLabel} maxLength={MENU_LABEL_MAX}
                onChange={(e) => { setMsg(null); setMenu({ ...menu, handoffLabel: e.target.value }); }} />
            </Field>
          </div>
        </Card>
        <Card>
          <h2 className="text-base font-semibold text-ink">{t("options")}</h2>
          <p className="mb-4 mt-1 text-sm text-muted">{t("options.hint")}</p>
          <OptionList list={menu.options} parent={[]} depth={1} t={t} on={{ patch, add, remove, move }} />
        </Card>
        <div className="flex flex-wrap items-center gap-3">
          <Button type="submit" disabled={pending}>{pending ? t("saving") : t("save")}</Button>
          <p role="status" aria-live="polite" className={`text-sm ${msg ? (msg.ok ? "text-ok" : "text-danger") : "text-muted"}`}>
            {msg?.text ?? (dirty ? t("unsaved") : "")}
          </p>
        </div>
      </form>
      <Tester menu={menu} lang={lang} t={t} />
    </div>
  );
}

type Ops = {
  patch: (p: Path, v: Partial<MenuOption>) => void; add: (parent: Path) => void; remove: (p: Path) => void; move: (p: Path, d: -1 | 1) => void;
};

function OptionList({ list, parent, depth, t, on }: { list: MenuOption[]; parent: Path; depth: number; t: (k: string, v?: Record<string, string | number>) => string; on: Ops }) {
  const small = "inline-flex min-h-11 items-center rounded-lg px-3 text-sm text-muted hover:bg-canvas hover:text-ink disabled:opacity-40";
  return (
    <div className="space-y-3">
      <ol className="space-y-3">
        {list.map((o, i) => {
          const path = [...parent, i];
          const name = o.label || `#${i + 1}`;
          return (
            <li key={o.id} className="rounded-xl border border-line bg-canvas/40 p-3">
              <div className="flex items-start gap-3">
                <span aria-hidden className="mt-2.5 w-6 shrink-0 text-right font-mono text-sm text-muted">{i + 1}.</span>
                <div className="min-w-0 flex-1 space-y-2">
                  <label className="block">
                    <span className="sr-only">{t("label")}</span>
                    <input className={inputCls} value={o.label} maxLength={MENU_LABEL_MAX} placeholder={t("label")} required
                      onChange={(e) => on.patch(path, { label: e.target.value })} />
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-xs text-muted">{t("answer")}</span>
                    <textarea className={`${inputCls} min-h-16`} value={o.answer} maxLength={MENU_ANSWER_MAX}
                      onChange={(e) => on.patch(path, { answer: e.target.value })} />
                    {o.options.length > 0 && <span className="mt-1 block text-xs text-muted">{t("answer.hint")}</span>}
                  </label>
                  <div className="flex flex-wrap gap-1">
                    <button type="button" className={small} onClick={() => on.move(path, -1)} disabled={i === 0} aria-label={`${t("up")}: ${name}`}>↑ {t("up")}</button>
                    <button type="button" className={small} onClick={() => on.move(path, 1)} disabled={i === list.length - 1} aria-label={`${t("down")}: ${name}`}>↓ {t("down")}</button>
                    {depth < MENU_MAX_DEPTH && o.options.length === 0 && (
                      <button type="button" className={small} onClick={() => on.add(path)}>+ {t("addSub")}</button>
                    )}
                    <button type="button" className={`${small} text-danger`} onClick={() => on.remove(path)} aria-label={`${t("remove")}: ${name}`}>{t("remove")}</button>
                  </div>
                  {o.options.length > 0 && (
                    <div className="mt-2 border-l-2 border-brand/30 pl-3">
                      <p className="mb-2 text-xs font-semibold text-muted">{t("sub", { label: name })}</p>
                      <OptionList list={o.options} parent={path} depth={depth + 1} t={t} on={on} />
                    </div>
                  )}
                </div>
              </div>
            </li>
          );
        })}
      </ol>
      {list.length < MENU_MAX_OPTIONS && <Button type="button" variant="secondary" onClick={() => on.add(parent)}>+ {t("add")}</Button>}
    </div>
  );
}

type Bubble = { from: "customer" | "bot"; text: string };
type TestChat = { key: string; chat: Bubble[]; path: string[] | null; ended: boolean };

function Tester({ menu, lang, t }: { menu: Menu; lang: "es" | "en"; t: (k: string) => string }) {
  const key = JSON.stringify(menu);
  const fresh = (): TestChat => {
    const r = menuStep(menu, null, "", lang);
    return { key, chat: r.kind === "reply" ? [{ from: "bot", text: r.text }] : [], path: r.kind === "reply" ? r.path : null, ended: false };
  };
  const [state, setState] = useState<TestChat>(fresh);
  const [input, setInput] = useState("");
  // The menu changed: the test conversation starts again (derived during render, no effect needed).
  const current = state.key === key ? state : fresh();

  function send() {
    const text = input.trim();
    if (!text || current.ended) return;
    const r = menuStep(menu, current.path, text, lang);
    const chat: Bubble[] = [...current.chat, { from: "customer", text }];
    if (r.kind === "handoff") setState({ ...current, chat: [...chat, { from: "bot", text: t("try.handoff") }], ended: true });
    else setState({ ...current, chat: [...chat, { from: "bot", text: r.text }], path: r.path });
    setInput("");
  }
  const reset = () => setState(fresh());

  return (
    <aside aria-labelledby="menu-try" className="lg:sticky lg:top-6 lg:self-start">
      <Card>
        <h2 id="menu-try" className="text-base font-semibold text-ink">{t("try")}</h2>
        <p className="mt-1 text-sm text-muted">{t("try.hint")}</p>
        <ol className="mt-4 max-h-[28rem] space-y-2 overflow-y-auto" aria-live="polite" data-testid="menu-tester">
          {current.chat.map((b, i) => (
            <li key={i} className={`max-w-[90%] whitespace-pre-wrap rounded-2xl px-3 py-2 text-sm ${b.from === "bot" ? "bg-canvas text-ink" : "ml-auto bg-brand text-on-brand"}`}>{b.text}</li>
          ))}
        </ol>
        <form onSubmit={(e) => { e.preventDefault(); send(); }} className="mt-3 flex gap-2">
          <label className="min-w-0 flex-1">
            <span className="sr-only">{t("try.placeholder")}</span>
            <input className={inputCls} value={input} onChange={(e) => setInput(e.target.value)} placeholder={t("try.placeholder")} disabled={current.ended} maxLength={200} />
          </label>
          <Button type="submit" variant="secondary" disabled={current.ended || !input.trim()}>{t("try.send")}</Button>
        </form>
        <button type="button" onClick={reset} className="mt-2 inline-flex min-h-11 items-center text-sm text-muted underline-offset-2 hover:text-ink hover:underline">{t("try.reset")}</button>
      </Card>
    </aside>
  );
}
