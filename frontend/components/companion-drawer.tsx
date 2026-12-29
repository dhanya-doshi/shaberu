"use client";

import { useEffect, useRef, useState } from "react";

import { HorizontalScrollStrip } from "@/components/horizontal-scroll-strip";
import { SparklesIcon, VolumeIcon, XIcon } from "@/components/icons";
import { usePlayer } from "@/components/player-provider";
import { errorMessage, getChats, sendChat } from "@/lib/api";
import type { ChatMessage } from "@/lib/types";

const QUICK_CHIPS = ["Key Takeaways", "Actionable Steps", "Quiz Me"];

/**
 * The grounded companion chat body, shared by the standalone drawer and the
 * tabbed Study drawer so Q&A stays available without obscuring the column.
 */
export function CompanionChatPanel({
  documentId,
  title,
  voiceId,
  onSpeak,
}: {
  documentId: string;
  title: string;
  voiceId: string;
  /**
   * Batch 17: the dedicated AI Companion listening view intercepts "Listen"
   * so its transport (scrubber / voice / speed / read-along) drives playback;
   * without it the panel narrates through the global dock as before.
   */
  onSpeak?: (message: ChatMessage) => void;
}) {
  const player = usePlayer();
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [loading, setLoading] = useState(false);
  const [sending, setSending] = useState(false);
  const [input, setInput] = useState("");
  const [error, setError] = useState<string | null>(null);
  const scroller = useRef<HTMLDivElement | null>(null);
  const loadedFor = useRef<string | null>(null);

  useEffect(() => {
    if (loadedFor.current === documentId) return;
    loadedFor.current = documentId;
    let cancelled = false;
    setLoading(true);
    setError(null);
    getChats(documentId)
      .then((history) => {
        if (!cancelled) setMessages(history);
      })
      .catch((cause) => {
        if (!cancelled) setError(errorMessage(cause));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [documentId]);

  useEffect(() => {
    const element = scroller.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [messages, sending]);

  const send = async (raw: string) => {
    const content = raw.trim();
    if (!content || sending) return;
    setSending(true);
    setError(null);
    setInput("");
    const optimistic: ChatMessage = {
      id: `local-${Date.now()}`,
      document_id: documentId,
      role: "user",
      content,
      created_at: new Date().toISOString(),
    };
    setMessages((previous) => [...previous, optimistic]);

    try {
      const reply = await sendChat(documentId, content);
      const answer: ChatMessage = {
        id: `assistant-${Date.now()}`,
        document_id: documentId,
        role: "assistant",
        content: reply.answer,
        created_at: new Date().toISOString(),
      };
      setMessages((previous) => [...previous, answer]);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setSending(false);
    }
  };

  const speak = (message: ChatMessage) => {
    if (onSpeak) {
      onSpeak(message);
      return;
    }
    void player.playText(message.content, {
      voiceId,
      meta: { title: "AI Companion", docTitle: title },
    });
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div
        ref={scroller}
        className="hide-scrollbar min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-4"
      >
        {loading && (
          <div className="space-y-3">
            <div className="h-16 w-4/5 animate-pulse rounded-2xl bg-white/[0.04]" />
            <div className="ml-auto h-10 w-2/3 animate-pulse rounded-2xl bg-white/[0.04]" />
          </div>
        )}

        {!loading && messages.length === 0 && (
          <div className="rounded-2xl border border-line px-4 py-5 text-sm text-white/55">
            Ask anything about <span className="text-white">{title}</span>. Answers stay
            grounded in the pages you have read.
          </div>
        )}

        {messages.map((message) => {
          const isUser = message.role === "user";
          return (
            <div key={message.id} className={isUser ? "flex justify-end" : "flex justify-start"}>
              <div
                className={`max-w-[88%] rounded-2xl px-4 py-3 text-sm leading-6 ${
                  isUser
                    ? "bg-accent text-white"
                    : "border border-line bg-white/[0.02] text-white/85"
                }`}
              >
                <p className="whitespace-pre-wrap">{message.content}</p>
                {!isUser && (
                  <button
                    type="button"
                    onClick={() => speak(message)}
                    className="mt-3 inline-flex items-center gap-1.5 rounded-full border border-line px-2.5 py-1 text-[10px] font-medium text-white/60 transition hover:border-accent/60 hover:text-accent"
                    aria-label="Read this reply aloud"
                  >
                    <VolumeIcon className="h-3.5 w-3.5" />
                    Listen
                  </button>
                )}
              </div>
            </div>
          );
        })}

        {sending && (
          <div className="flex items-center gap-2 text-xs text-white/40">
            <span className="h-2 w-2 animate-pulse rounded-full bg-accent" />
            Thinking…
          </div>
        )}

        {error && <p className="text-xs text-white/60">{error}</p>}
      </div>

      <div className="safe-bottom border-t border-line px-4 py-3">
        <div className="mb-2.5">
          <HorizontalScrollStrip ariaLabel="Quick prompts" className="gap-2">
            {QUICK_CHIPS.map((chip) => (
              <button
                key={chip}
                type="button"
                className="chip shrink-0"
                disabled={sending}
                onClick={() => void send(chip)}
              >
                {chip}
              </button>
            ))}
          </HorizontalScrollStrip>
        </div>
        <form
          className="flex items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void send(input);
          }}
        >
          <input
            className="input"
            placeholder="Ask about this book…"
            value={input}
            disabled={sending}
            onChange={(event) => setInput(event.target.value)}
          />
          <button type="submit" className="btn-primary px-4 py-3" disabled={sending || !input.trim()}>
            Send
          </button>
        </form>
      </div>
    </div>
  );
}

export function CompanionDrawer({
  open,
  documentId,
  title,
  voiceId,
  onClose,
}: {
  open: boolean;
  documentId: string;
  title: string;
  voiceId: string;
  onClose: () => void;
}) {
  return (
    <div
      className={`fixed inset-0 z-50 ${open ? "pointer-events-auto" : "pointer-events-none"}`}
      aria-hidden={!open}
    >
      <button
        type="button"
        aria-label="Close AI Companion"
        onClick={onClose}
        className={`absolute inset-0 bg-black/80 backdrop-blur-sm transition-opacity ${
          open ? "opacity-100" : "opacity-0"
        }`}
      />
      <section
        role="dialog"
        aria-modal="true"
        aria-label="AI Companion"
        className={`absolute inset-x-0 bottom-0 mx-auto flex max-h-[88vh] w-full max-w-xl flex-col overflow-hidden rounded-t-3xl border border-line bg-black transition-transform duration-300 ${
          open ? "translate-y-0" : "translate-y-full"
        }`}
      >
        <header className="flex items-center justify-between gap-3 border-b border-line px-5 py-4">
          <div className="flex items-center gap-3">
            <span className="flex h-9 w-9 items-center justify-center rounded-xl border border-accent/40 bg-accent/10 text-accent">
              <SparklesIcon className="h-4 w-4" />
            </span>
            <div>
              <h2 className="text-sm font-semibold">AI Companion</h2>
              <p className="text-[11px] text-white/40">Remembers your conversation across days</p>
            </div>
          </div>
          <button type="button" className="icon-button" onClick={onClose} aria-label="Close">
            <XIcon className="h-4 w-4" />
          </button>
        </header>

        {open && (
          <CompanionChatPanel
            documentId={documentId}
            title={title}
            voiceId={voiceId}
          />
        )}
      </section>
    </div>
  );
}
