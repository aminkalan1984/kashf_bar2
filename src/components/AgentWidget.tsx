import { useEffect, useRef, useState } from "react";
import {
  Bot,
  Clock,
  Database,
  ExternalLink,
  MapPin,
  Package,
  Phone,
  Plus,
  RotateCcw,
  Search,
  Send,
  Sparkles,
  Truck,
  X,
} from "lucide-react";
import { fa } from "../lib/freight";
import { request } from "./Dialogs";

type Mode = "data" | "search";

type AgentLoad = {
  itemId: string | null;
  title: string;
  category: string;
  origin: string;
  destination: string;
  commodity: string;
  weight: string;
  vehicle: string;
  timing: string;
  summary: string;
  contact: string;
  url: string;
};

type AgentSource = { title: string; url: string };

type AgentResponse = {
  mode: Mode;
  reply: string;
  loads?: AgentLoad[];
  suggestions?: string[];
  sources?: AgentSource[];
  errors?: string[];
  ingested?: number;
  skipped?: number;
};

type AgentInfo = {
  ai: boolean;
  search: { ready: boolean; keyed: boolean; backup: boolean };
};

type ChatMessage = {
  id: number;
  role: "user" | "assistant";
  text: string;
  mode?: Mode;
  loads?: AgentLoad[];
  sources?: AgentSource[];
  suggestions?: string[];
  errors?: string[];
  note?: string;
};

type HistoryEntry = { role: "user" | "assistant"; content: string };

const dataSuggestions = [
  "بارهای واقعی امروز را دسته‌بندی کن",
  "بارهای فوری با مهلت نزدیک",
  "بارهای بین‌المللی و ترانزیت",
];

const searchSuggestions = [
  "بار صادراتی به ترکیه امروز",
  "بارگیری تهران به اصفهان",
  "بار ترانزیت به عراق",
];

function groupLoads(loads: AgentLoad[]) {
  const groups = new Map<string, AgentLoad[]>();
  for (const load of loads) {
    const category = load.category.trim() || "سایر";
    const list = groups.get(category) || [];
    list.push(load);
    groups.set(category, list);
  }
  return [...groups.entries()];
}

export function AgentWidget({
  openItem,
  onDataChanged,
}: {
  openItem?: (id: string) => void;
  onDataChanged?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<Mode>("data");
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [busyMode, setBusyMode] = useState<Mode>("data");
  const [error, setError] = useState<string>("");
  const [ingest, setIngest] = useState(false);
  const [info, setInfo] = useState<AgentInfo | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const sequence = useRef(0);
  const attempt = useRef<{
    text: string;
    mode: Mode;
    history: HistoryEntry[];
    ingest: boolean;
  } | null>(null);

  useEffect(() => {
    if (!open) return;
    const timer = window.setTimeout(() => inputRef.current?.focus(), 120);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  useEffect(() => {
    if (!open || info) return;
    let alive = true;
    request<AgentInfo>({ action: "agent-info" })
      .then((data) => {
        if (alive) setInfo(data);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [open, info]);

  useEffect(() => {
    const node = listRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [messages, busy, open]);

  async function run(
    text: string,
    targetMode: Mode,
    history: HistoryEntry[],
    withIngest: boolean,
    appendUser: boolean,
  ) {
    if (busy) return;
    setError("");
    if (appendUser) {
      const id = ++sequence.current;
      setMessages((previous) => [
        ...previous,
        { id, role: "user", text },
      ]);
    }
    setInput("");
    setBusy(true);
    setBusyMode(targetMode);
    try {
      const data = await request<AgentResponse>(
        targetMode === "data"
          ? { action: "agent-chat", message: text, history }
          : {
              action: "agent-search",
              query: text,
              deep: true,
              ingest: withIngest,
              permission: withIngest ? true : undefined,
            },
      );
      const loads = Array.isArray(data.loads) ? data.loads : [];
      const ingested = typeof data.ingested === "number" ? data.ingested : 0;
      const note =
        targetMode === "search" && withIngest
          ? ingested > 0
            ? `${fa(ingested)} نتیجه به داشبورد اضافه شد.`
            : "نتیجهٔ قابل‌افزودنی به داشبورد پیدا نشد."
          : "";
      const id = ++sequence.current;
      setMessages((previous) => [
        ...previous,
        {
          id,
          role: "assistant",
          mode: targetMode,
          text: data.reply || "پاسخ روشنی دریافت نشد. دوباره تلاش کنید.",
          loads,
          sources: Array.isArray(data.sources) ? data.sources : [],
          suggestions: Array.isArray(data.suggestions)
            ? data.suggestions
            : [],
          errors: Array.isArray(data.errors) ? data.errors : [],
          note,
        },
      ]);
      if (targetMode === "search" && withIngest && ingested > 0)
        onDataChanged?.();
    } catch (caught) {
      setError(
        caught instanceof Error
          ? caught.message
          : "ارتباط برقرار نشد. دوباره تلاش کنید.",
      );
    } finally {
      setBusy(false);
    }
  }

  function submit(rawText: string, targetMode: Mode = mode) {
    const text = rawText.trim();
    if (!text || busy) return;
    const history: HistoryEntry[] = messages
      .slice(-8)
      .map((message) => ({
        role: message.role,
        content: message.text.slice(0, 1800),
      }));
    attempt.current = { text, mode: targetMode, history, ingest };
    void run(text, targetMode, history, ingest, true);
  }

  function retry() {
    const last = attempt.current;
    if (!last || busy) return;
    void run(
      last.text,
      last.mode,
      last.history,
      last.ingest,
      false,
    );
  }

  function resetChat() {
    if (busy) return;
    setMessages([]);
    setError("");
    setInput("");
    attempt.current = null;
    inputRef.current?.focus();
  }

  const hasConversation = messages.length > 0 || busy;

  return (
    <>
      <button
        type="button"
        className={`agent-fab ${open ? "open" : ""}`}
        onClick={() => setOpen((value) => !value)}
        aria-label={
          open ? "بستن دستیار هوشمند کشف‌بار" : "باز کردن دستیار هوشمند کشف‌بار"
        }
        aria-expanded={open}
        title="دستیار هوشمند کشف‌بار"
      >
        {open ? <X /> : <Bot />}
        {!open && <i className="agent-fab-ring" aria-hidden="true" />}
      </button>

      {open && (
        <section
          className="agent-panel"
          role="dialog"
          aria-label="دستیار هوشمند کشف‌بار"
        >
          <header className="agent-head">
            <div className="agent-head-id">
              <span className="agent-avatar" aria-hidden="true">
                <Sparkles />
              </span>
              <div>
                <h2>دستیار هوشمند کشف‌بار</h2>
                <p>تحلیل داده‌های تازه و جستجوی عمیق وب</p>
              </div>
            </div>
            <div className="agent-head-actions">
              <button
                type="button"
                onClick={resetChat}
                disabled={busy || !messages.length}
                aria-label="گفتگوی جدید"
                title="گفتگوی جدید"
              >
                <Plus />
              </button>
              <button
                type="button"
                onClick={() => setOpen(false)}
                aria-label="بستن دستیار"
                title="بستن"
              >
                <X />
              </button>
            </div>
          </header>

          <div className="agent-modes" role="tablist" aria-label="حالت دستیار">
            <button
              type="button"
              role="tab"
              aria-selected={mode === "data"}
              className={mode === "data" ? "on" : ""}
              disabled={busy}
              onClick={() => setMode("data")}
            >
              <Database />
              داده‌های کشف‌بار
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === "search"}
              className={mode === "search" ? "on" : ""}
              disabled={busy}
              onClick={() => setMode("search")}
            >
              <Search />
              جستجوی عمیق وب
            </button>
          </div>

          <div className="agent-body" ref={listRef}>
            {!hasConversation && (
              <div className="agent-empty">
                <div className="agent-empty-icon" aria-hidden="true">
                  <Bot />
                </div>
                <h3>سلام! چطور کمکت کنم؟</h3>
                <p>
                  {mode === "data"
                    ? "از آخرین بارهای استخراج‌شدهٔ کشف‌بار، گزارش ساده و دسته‌بندی‌شده می‌سازم. می‌توانی دربارهٔ مسیر، کالا، مهلت یا وضعیت بار بپرسی."
                    : "در وب و منابع عمومی دنبال بارهای تازه می‌گردم، صفحه‌های مرتبط را می‌خوانم و فقط بارهای واقعی را با نشانی منبع مرتب می‌کنم."}
                </p>
                {info && !info.ai && (
                  <div className="agent-offline">
                    سرویس هوش مصنوعی هنوز در تنظیمات پروژه ثبت نشده است.
                  </div>
                )}
                <div className="agent-chips">
                  {(mode === "data"
                    ? dataSuggestions
                    : searchSuggestions
                  ).map((suggestion) => (
                    <button
                      type="button"
                      key={suggestion}
                      onClick={() => submit(suggestion)}
                    >
                      {suggestion}
                    </button>
                  ))}
                </div>
                {mode === "search" && info && (
                  <p className="agent-capability">
                    جستجوی وب و خواندن صفحه‌ها فعال است
                    {info.search.keyed ? " (با کلید سازمانی)" : ""}.
                  </p>
                )}
              </div>
            )}

            {messages.map((message) =>
              message.role === "user" ? (
                <div key={message.id} className="agent-msg user">
                  <div className="agent-bubble">{message.text}</div>
                </div>
              ) : (
                <div key={message.id} className="agent-msg assistant">
                  <div className="agent-bubble">
                    <div className="agent-reply">{message.text}</div>
                    {message.loads && message.loads.length > 0 && (
                      <div className="agent-groups">
                        {groupLoads(message.loads).map(([category, list]) => (
                          <div className="agent-group" key={category}>
                            <div className="agent-group-title">
                              <span>{category}</span>
                              <i>{fa(list.length)} مورد</i>
                            </div>
                            {list.map((load, index) => (
                              <article
                                className="agent-load"
                                key={`${load.itemId || load.url || load.title}-${index}`}
                              >
                                <div className="agent-load-head">
                                  <strong>{load.title}</strong>
                                </div>
                                {(load.origin || load.destination) && (
                                  <div className="agent-load-route">
                                    <MapPin />
                                    <span>{load.origin || "—"}</span>
                                    <i aria-hidden="true">←</i>
                                    <span>{load.destination || "—"}</span>
                                  </div>
                                )}
                                <div className="agent-load-facts">
                                  {load.commodity && (
                                    <span>
                                      <Package />
                                      {load.commodity}
                                    </span>
                                  )}
                                  {load.weight && (
                                    <span>
                                      <Truck />
                                      {load.weight}
                                    </span>
                                  )}
                                  {load.vehicle && <span>{load.vehicle}</span>}
                                  {load.timing && (
                                    <span>
                                      <Clock />
                                      {load.timing}
                                    </span>
                                  )}
                                </div>
                                {load.summary && (
                                  <p className="agent-load-summary">
                                    {load.summary}
                                  </p>
                                )}
                                {(load.contact ||
                                  load.itemId ||
                                  load.url) && (
                                  <div className="agent-load-actions">
                                    {load.contact && (
                                      <span
                                        className="agent-contact"
                                        dir="ltr"
                                      >
                                        <Phone />
                                        {load.contact}
                                      </span>
                                    )}
                                    {load.itemId && openItem && (
                                      <button
                                        type="button"
                                        onClick={() =>
                                          openItem(load.itemId as string)
                                        }
                                      >
                                        مشاهده در داشبورد
                                      </button>
                                    )}
                                    {load.url && (
                                      <a
                                        href={load.url}
                                        target="_blank"
                                        rel="noreferrer noopener"
                                      >
                                        منبع
                                        <ExternalLink />
                                      </a>
                                    )}
                                  </div>
                                )}
                              </article>
                            ))}
                          </div>
                        ))}
                      </div>
                    )}
                    {message.sources && message.sources.length > 0 && (
                      <details className="agent-sources">
                        <summary>
                          {fa(message.sources.length)} منبع وب
                        </summary>
                        <ul>
                          {message.sources.map((source) => (
                            <li key={source.url}>
                              <a
                                href={source.url}
                                target="_blank"
                                rel="noreferrer noopener"
                              >
                                {source.title || source.url}
                                <ExternalLink />
                              </a>
                            </li>
                          ))}
                        </ul>
                      </details>
                    )}
                    {message.errors && message.errors.length > 0 && (
                      <div className="agent-msg-note">
                        {[...new Set(message.errors)].join(" ")}
                      </div>
                    )}
                    {message.note && (
                      <div className="agent-msg-success">{message.note}</div>
                    )}
                  </div>
                  {message.suggestions && message.suggestions.length > 0 && (
                    <div className="agent-followups">
                      {message.suggestions.map((suggestion) => (
                        <button
                          type="button"
                          key={suggestion}
                          disabled={busy}
                          onClick={() =>
                            submit(suggestion, message.mode || mode)
                          }
                        >
                          {suggestion}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              ),
            )}

            {busy && (
              <div className="agent-msg assistant" role="status">
                <div className="agent-bubble agent-thinking">
                  <span className="agent-dots" aria-hidden="true">
                    <i />
                    <i />
                    <i />
                  </span>
                  {busyMode === "data"
                    ? "در حال بررسی آخرین داده‌ها…"
                    : "در حال جستجوی عمیق و خواندن صفحه‌ها…"}
                </div>
              </div>
            )}
          </div>

          {error && (
            <div className="agent-error" role="alert">
              <span>{error}</span>
              {attempt.current && (
                <button type="button" onClick={retry}>
                  <RotateCcw />
                  تلاش دوباره
                </button>
              )}
            </div>
          )}

          <form
            className="agent-composer"
            onSubmit={(event) => {
              event.preventDefault();
              submit(input);
            }}
          >
            {mode === "search" && (
              <label className="agent-ingest">
                <input
                  type="checkbox"
                  checked={ingest}
                  disabled={busy}
                  onChange={(event) => setIngest(event.target.checked)}
                />
                <span>نتایج وب به داشبورد اضافه شود</span>
              </label>
            )}
            <div className="agent-input-row">
              <textarea
                ref={inputRef}
                value={input}
                rows={1}
                maxLength={2000}
                onChange={(event) => setInput(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.shiftKey) {
                    event.preventDefault();
                    submit(input);
                  }
                }}
                placeholder={
                  mode === "data"
                    ? "مثلاً: بارهای فوری امروز را نشان بده…"
                    : "مثلاً: بار صادراتی به ترکیه امروز…"
                }
                aria-label="پیام به دستیار هوشمند"
              />
              <button
                type="submit"
                className="agent-send"
                disabled={busy || !input.trim()}
                aria-label="ارسال پیام"
                title="ارسال"
              >
                <Send />
              </button>
            </div>
            <p className="agent-disclaimer">
              پاسخ‌ها با هوش مصنوعی ساخته می‌شوند؛ پیش از تماس، صحت و تازگی بار
              را بررسی کنید.
            </p>
          </form>
        </section>
      )}
    </>
  );
}
