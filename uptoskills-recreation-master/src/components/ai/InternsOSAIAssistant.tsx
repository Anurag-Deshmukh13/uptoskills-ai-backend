import React, { useState, useRef, useEffect, useCallback } from 'react';
import {
  Sparkles,
  X,
  Send,
  Mic,
  Volume2,
  VolumeX,
  BookOpen,
  AlertCircle,
  ShieldAlert,
  RotateCcw,
  ExternalLink,
  Copy,
  Check,
  Square,
  RefreshCw,
  Cpu,
  GripVertical,
  LocateFixed
} from 'lucide-react';
import type { RagResponse, ConversationMessage } from '../../types';
import { BrandLogo } from '../common/BrandLogo';
import { SafeMarkdownRenderer } from './SafeMarkdownRenderer';
import { aiProvider } from '../../services/aiProvider';
import { sanitizeHttpUrl } from '../../services/runtimeConfig';
import { useDraggableAssistant } from '../../hooks/useDraggableAssistant';
import { isAssistantProgressiveRevealEnabled } from '../../services/assistantReveal';

interface Message {
  id: string;
  sender: 'user' | 'assistant';
  text: string;
  fullText?: string;
  revealedText?: string;
  isRevealing?: boolean;
  responseMeta?: RagResponse;
  timestamp: string;
  failedPrompt?: string;
}

type SpeechRecognitionLike = {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  onresult: ((event: {
    resultIndex: number;
    results: ArrayLike<ArrayLike<{ transcript: string }>>;
  }) => void) | null;
  onerror: ((event: { error?: string }) => void) | null;
  onstart: (() => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
};

type SpeechRecognitionWindow = Window & {
  SpeechRecognition?: new () => SpeechRecognitionLike;
  webkitSpeechRecognition?: new () => SpeechRecognitionLike;
};

export const InternsOSAIAssistant: React.FC = () => {
  const [isOpen, setIsOpen] = useState(false);
  const [input, setInput] = useState('');
  const [isListening, setIsListening] = useState(false);
  const [speechError, setSpeechError] = useState('');
  const [autoSpeak, setAutoSpeak] = useState(false);
  const [speakingId, setSpeakingId] = useState<string | null>(null);
  const [messages, setMessages] = useState<Message[]>([
    {
      id: 'welcome-ios',
      sender: 'assistant',
      text: "Welcome to the Interns OS Assistant!\n\nI can assist you with:\n- **Daily task submissions & GitHub proof links**\n- **Attendance check-in rules (85%+ requirement)**\n- **Mentor ratings (10-point evaluation rubric)**\n- **Certificate issuance and LinkedIn verification**\n\nHow can I help with your internship workflow today?",
      timestamp: 'Just now'
    }
  ]);
  const [isTyping, setIsTyping] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [providerStatus, setProviderStatus] = useState(() => aiProvider.getStatus());
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const conversationRef = useRef<HTMLDivElement>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const launcherRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const userInitiatedSpeechRef = useRef(false);
  const drag = useDraggableAssistant({ scope: 'interns_os' });
  const [viewport, setViewport] = useState({
    width: typeof window !== 'undefined' ? window.innerWidth : 1280,
    height: typeof window !== 'undefined' ? window.innerHeight : 800
  });
  const shouldAutoScrollRef = useRef(true);
  const revealTimers = useRef(new Map());
  const progressiveRevealEnabled = isAssistantProgressiveRevealEnabled();

  const stopSpeechPlayback = useCallback(() => {
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }
    setSpeakingId(null);
  }, []);

  const speakMessage = useCallback((id: string, text: string) => {
    if (!('speechSynthesis' in window)) {
      setSpeechError('Voice playback is not supported in this browser.');
      return;
    }

    if (speakingId === id) {
      stopSpeechPlayback();
      return;
    }

    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = 'en-IN';
    utterance.rate = 1;
    utterance.onend = () => setSpeakingId(null);
    utterance.onerror = () => setSpeakingId(null);
    setSpeakingId(id);
    window.speechSynthesis.speak(utterance);
  }, [speakingId, stopSpeechPlayback]);

  useEffect(() => {
    userInitiatedSpeechRef.current = false;
    recognitionRef.current?.abort();
    recognitionRef.current = null;
    setIsListening(false);
    setSpeechError('');
    stopSpeechPlayback();

    if (!isOpen) return;

    let active = true;
    void aiProvider.refreshStatus()
      .then(status => { if (active) setProviderStatus(status); })
      .catch(() => { /* Optional live status check */ });

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setIsOpen(false);
        launcherRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      active = false;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [isOpen, stopSpeechPlayback]);

  useEffect(() => {
    return () => {
      userInitiatedSpeechRef.current = false;
      recognitionRef.current?.abort();
      stopSpeechPlayback();
    };
  }, [stopSpeechPlayback]);

  useEffect(() => {
    if (!isOpen) return;
    const conversation = conversationRef.current;
    if (conversation) {
      conversation.scrollTop = 0;
    }
  }, [isOpen]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onResize = () => setViewport({ width: window.innerWidth, height: window.innerHeight });
    window.addEventListener('resize', onResize);
    window.addEventListener('orientationchange', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      window.removeEventListener('orientationchange', onResize);
    };
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    const conversation = conversationRef.current;
    if (!conversation) return;
    const handleScroll = () => {
      const nearBottom = conversation.scrollHeight - conversation.scrollTop - conversation.clientHeight < 100;
      shouldAutoScrollRef.current = nearBottom;
    };
    conversation.addEventListener('scroll', handleScroll, { passive: true });
    return () => conversation.removeEventListener('scroll', handleScroll);
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    if (!shouldAutoScrollRef.current) return;
    const conversation = conversationRef.current;
    if (conversation) {
      conversation.scrollTo({ top: conversation.scrollHeight, behavior: 'smooth' });
    }
  }, [messages, isTyping, isOpen]);

  const cancelReveal = useCallback((messageId?: string) => {
    if (messageId) {
      const timer = revealTimers.current.get(messageId);
      if (timer) window.clearTimeout(timer);
      revealTimers.current.delete(messageId);
    } else {
      revealTimers.current.forEach(timer => window.clearTimeout(timer));
      revealTimers.current.clear();
    }
  }, []);

  const handleReset = () => {
    userInitiatedSpeechRef.current = false;
    recognitionRef.current?.abort();
    recognitionRef.current = null;
    setIsListening(false);
    setSpeechError('');
    stopSpeechPlayback();
    abortControllerRef.current?.abort();
    cancelReveal();
    setIsTyping(false);
    setMessages([
      {
        id: `welcome-${Date.now()}`,
        sender: 'assistant',
        text: 'New session started! What cohort task, meeting, or policy question can I help you with?',
        timestamp: 'Just now'
      }
    ]);
    setInput('');
  };

  const handleStop = () => {
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    cancelReveal();
    setMessages(prev => prev.map(message =>
      message.isRevealing
        ? { ...message, revealedText: message.fullText ?? message.text, isRevealing: false }
        : message
    ));
    setIsTyping(false);
  };

  const handleCopyMessage = (id: string, text: string) => {
    navigator.clipboard?.writeText(text);
    setCopiedId(id);
    setTimeout(() => setCopiedId(null), 1800);
  };

  const revealMessage = useCallback((messageId: string, fullText: string) => {
    if (!progressiveRevealEnabled) {
      setMessages(prev => prev.map(message =>
        message.id === messageId
          ? { ...message, revealedText: fullText, isRevealing: false }
          : message
      ));
      if (autoSpeak) {
        speakMessage(messageId, fullText);
      }
      return;
    }

    const chunkSize = fullText.length > 1200 ? 14 : 7;
    const delay = 18;
    let index = 0;

    const step = () => {
      index = Math.min(fullText.length, index + chunkSize);
      const done = index >= fullText.length;
      setMessages(prev => prev.map(message =>
        message.id === messageId
          ? { ...message, revealedText: fullText.slice(0, index), isRevealing: !done }
          : message
      ));

      if (!done) {
        const timer = window.setTimeout(step, delay);
        revealTimers.current.set(messageId, timer);
      } else {
        revealTimers.current.delete(messageId);
        if (autoSpeak) {
          speakMessage(messageId, fullText);
        }
      }
    };

    step();
  }, [progressiveRevealEnabled, autoSpeak, speakMessage]);

  const submitQuery = async (queryText: string) => {
    const query = queryText.trim();
    if (!query || isTyping) return;

    if (isListening) {
      userInitiatedSpeechRef.current = false;
      recognitionRef.current?.abort();
      recognitionRef.current = null;
      setIsListening(false);
    }

    const userMsg: Message = {
      id: String(Date.now()),
      sender: 'user',
      text: query,
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    };

    const currentHistory: ConversationMessage[] = messages.map(m => ({
      role: m.sender,
      content: m.text
    }));

    setMessages(prev => [...prev, userMsg]);
    setInput('');
    shouldAutoScrollRef.current = true;
    setIsTyping(true);

    const controller = new AbortController();
    abortControllerRef.current = controller;

    try {
      const { internsRagService } = await import('../../services/internsRagService');
      let ragResult;
      try {
        ragResult = await internsRagService.queryAsync(query, currentHistory, { signal: controller.signal });
      } catch (err) {
        if (controller.signal.aborted) throw err;
        ragResult = internsRagService.query(query, currentHistory);
      }
      const assistantId = String(Date.now() + 1);
      setMessages(prev => [...prev, {
        id: assistantId,
        sender: 'assistant',
        text: ragResult.answer,
        fullText: ragResult.answer,
        revealedText: progressiveRevealEnabled ? '' : ragResult.answer,
        isRevealing: progressiveRevealEnabled,
        responseMeta: ragResult,
        timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      }]);
      if (progressiveRevealEnabled) {
        revealMessage(assistantId, ragResult.answer);
      } else if (autoSpeak) {
        speakMessage(assistantId, ragResult.answer);
      }
    } catch {
      setMessages(prev => [...prev, {
        id: String(Date.now() + 1),
        sender: 'assistant',
        text: controller.signal.aborted ? 'Generation stopped.' : 'The Interns OS knowledge service could not be loaded. Please try again in a moment.',
        failedPrompt: query,
        timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      }]);
    } finally {
      abortControllerRef.current = null;
      setIsTyping(false);
    }
  };

  const handleSend = async (e: React.FormEvent) => {
    e.preventDefault();
    await submitQuery(input);
  };

  const startListening = () => {
    const SpeechRecognitionCtor =
      (window as SpeechRecognitionWindow).SpeechRecognition ||
      (window as SpeechRecognitionWindow).webkitSpeechRecognition;

    if (!SpeechRecognitionCtor) {
      setSpeechError('Speech recognition is not supported in this browser.');
      return;
    }

    stopSpeechPlayback();
    recognitionRef.current?.abort();
    userInitiatedSpeechRef.current = true;
    setSpeechError('');

    const recognition = new SpeechRecognitionCtor();
    recognition.lang = 'en-IN';
    recognition.interimResults = true;
    recognition.continuous = false;

    recognition.onstart = () => {
      if (!userInitiatedSpeechRef.current) {
        recognition.abort();
        return;
      }
      setIsListening(true);
      setSpeechError('');
    };

    recognition.onresult = (event) => {
      if (!userInitiatedSpeechRef.current) return;
      let transcript = '';
      for (let i = 0; i < event.results.length; i += 1) {
        transcript += event.results[i][0].transcript;
      }
      setInput(transcript);
    };

    recognition.onerror = (event) => {
      userInitiatedSpeechRef.current = false;
      setIsListening(false);
      if (event.error !== 'aborted') {
        setSpeechError(`Microphone error: ${event.error || 'Unknown error'}`);
      }
    };

    recognition.onend = () => {
      userInitiatedSpeechRef.current = false;
      setIsListening(false);
      recognitionRef.current = null;
      inputRef.current?.focus();
    };

    recognitionRef.current = recognition;

    try {
      recognition.start();
    } catch (error) {
      userInitiatedSpeechRef.current = false;
      setIsListening(false);
      setSpeechError(
        error instanceof Error ? error.message : 'Unable to start microphone.'
      );
    }
  };

  const stopListening = () => {
    userInitiatedSpeechRef.current = false;
    recognitionRef.current?.stop();
    recognitionRef.current = null;
    setIsListening(false);
    inputRef.current?.focus();
  };

  const panelWidth = Math.min(440, viewport.width - 16);
  const panelHeight = Math.min(560, viewport.height - 88);
  const panelMargin = 8;
  let baseLeft = 0;
  let baseTop = 0;
  if (drag.position) {
    baseLeft = drag.position.left;
    baseTop = drag.position.top;
  } else {
    baseLeft = viewport.width - 187 - 16;
    baseTop = viewport.height - 46 - 16;
  }
  const globalLeft = Math.min(Math.max(panelMargin, baseLeft), viewport.width - panelWidth - panelMargin);
  const globalTop = Math.min(Math.max(panelMargin, baseTop), viewport.height - panelHeight - panelMargin);
  const panelOffsetX = globalLeft - baseLeft;
  const panelOffsetY = globalTop - baseTop;

  return (
    <div ref={drag.containerRef} style={drag.style} className="fixed z-50">
      {!isOpen && (
        <button
          ref={launcherRef}
          type="button"
          onPointerDown={drag.startDrag}
          onClick={() => {
            if (drag.consumeDrag()) return;
            setIsOpen(true);
          }}
          aria-expanded={false}
          title="Drag to move; click to open"
          className="group flex items-center gap-2.5 px-4 py-2.5 rounded-full bg-gradient-to-r from-orange-600 via-amber-600 to-emerald-600 hover:from-orange-500 hover:via-amber-500 hover:to-emerald-500 text-white font-semibold shadow-[0_8px_28px_rgba(234,88,12,0.45)] hover:shadow-[0_12px_34px_rgba(245,158,11,0.65)] hover:-translate-y-0.5 active:scale-95 transition-all duration-200 border border-white/25 ring-1 ring-amber-400/30 min-h-[44px] touch-none select-none"
          style={{ userSelect: 'none', WebkitUserSelect: 'none', WebkitTouchCallout: 'none', touchAction: 'none' }}
          aria-label="Open Ask Mentor (drag to reposition)"
        >
          <GripVertical className="w-3.5 h-3.5 text-white/60 group-hover:text-white/90 transition-colors" aria-hidden="true" />
          <span className="flex items-center justify-center w-6 h-6 rounded-full bg-white/15 backdrop-blur-sm">
            <Sparkles className="w-3.5 h-3.5 text-amber-200" aria-hidden="true" />
          </span>
          <span className="text-sm tracking-wide">Ask Mentor</span>
          <span className="relative flex h-2 w-2">
            <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-300 opacity-75"></span>
            <span className="relative inline-flex rounded-full h-2 w-2 bg-emerald-400"></span>
          </span>
        </button>
      )}

      {isOpen && (
        <div
          role="dialog"
          aria-label="Interns OS Workflow Assistant"
          className="w-[calc(100vw-1rem)] sm:w-[440px] max-w-[min(440px,calc(100vw-1rem))] h-[min(560px,calc(100dvh-5.5rem))] rounded-2xl bg-[#1f2937] border border-gray-700 shadow-2xl flex flex-col overflow-hidden"
          style={{ transform: `translate(${panelOffsetX}px, ${panelOffsetY}px)` }}
        >
          <div className="bg-gradient-to-r from-orange-950 via-gray-900 to-[#1f2937] p-3.5 sm:p-4 border-b border-gray-700 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2.5 min-w-0">
              <button
                type="button"
                onPointerDown={drag.startDrag}
                onKeyDown={drag.handleKeyDown}
                aria-label="Move AI assistant"
                title="Drag to move; arrow keys to reposition; Home resets"
                className={`p-1.5 rounded-lg text-gray-300 hover:text-white hover:bg-gray-800 transition-colors touch-none select-none ${drag.isDragging ? 'cursor-grabbing' : 'cursor-grab'}`}
              >
                <GripVertical className="w-4 h-4" aria-hidden="true" />
              </button>
              <BrandLogo className="w-[96px] shrink-0 rounded" />
              <div className="min-w-0">
                <div className="text-sm font-bold text-white flex items-center gap-1.5 truncate">
                  <span className="truncate">Interns OS Guide</span>
                  <span title="Role-Restricted Intern Handbook" className="shrink-0">
                    <ShieldAlert className="w-3.5 h-3.5 text-orange-400" aria-hidden="true" />
                  </span>
                </div>
                <div className="text-[10px] sm:text-[11px] text-gray-300 flex items-center gap-1 truncate">
                  <Cpu className="w-3 h-3 text-orange-400 shrink-0" aria-hidden="true" />
                  <span className="truncate">{providerStatus.providerName} · {providerStatus.model}</span>
                </div>
              </div>
            </div>

            <div className="flex items-center gap-1 shrink-0">
              <button
                type="button"
                onClick={() => {
                  if (autoSpeak) stopSpeechPlayback();
                  setAutoSpeak(prev => !prev);
                }}
                title={autoSpeak ? 'Voice replies ON (click for written only)' : 'Written replies only (click to enable voice replies)'}
                aria-label={autoSpeak ? 'Disable automatic voice replies' : 'Enable automatic voice replies'}
                className={`p-2 rounded-lg transition-colors ${
                  autoSpeak
                    ? 'text-emerald-400 bg-emerald-500/15 hover:bg-emerald-500/25'
                    : 'text-gray-300 hover:text-white hover:bg-gray-800'
                }`}
              >
                {autoSpeak ? <Volume2 className="w-4 h-4" /> : <VolumeX className="w-4 h-4" />}
              </button>
              <button
                type="button"
                onClick={drag.resetPosition}
                title="Reset assistant position"
                aria-label="Reset assistant position"
                className="p-2 rounded-lg text-gray-300 hover:text-white hover:bg-gray-800 transition-colors"
              >
                <LocateFixed className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={handleReset}
                title="Start new conversation"
                aria-label="Start new conversation"
                className="p-2 rounded-lg text-gray-300 hover:text-white hover:bg-gray-800 transition-colors"
              >
                <RotateCcw className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={() => setIsOpen(false)}
                className="p-2 rounded-lg text-gray-300 hover:text-white hover:bg-gray-800 transition-colors"
                aria-label="Close Assistant"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
          </div>

          <div
            ref={conversationRef}
            role="log"
            aria-live="polite"
            aria-label="Interns OS conversation messages"
            className="flex-1 overflow-y-auto p-4 space-y-3.5 bg-[#111827]/80 overscroll-contain"
          >
            {messages.map(msg => (
              <div
                key={msg.id}
                className={`flex flex-col ${msg.sender === 'user' ? 'items-end' : 'items-start'} ai-message-in`}
              >
                <div
                  className={`max-w-[90%] rounded-2xl px-3.5 sm:px-4 py-2.5 text-xs sm:text-sm leading-relaxed ${
                    msg.sender === 'user'
                      ? 'bg-orange-600 text-white rounded-br-none shadow-md'
                      : 'bg-[#1e293b] text-gray-200 border border-gray-700/80 rounded-bl-none shadow-md'
                  }`}
                >
                  <SafeMarkdownRenderer content={msg.revealedText ?? msg.text} />

                  {msg.sender === 'assistant' && msg.id !== 'welcome-ios' && (
                    <div className="mt-2 pt-1.5 border-t border-gray-700/50 flex flex-wrap items-center justify-between gap-2 text-[10px] text-gray-400">
                      <div className="flex items-center gap-2">
                        {msg.responseMeta?.model && <span>{msg.responseMeta.provider?.name || 'Local'} · {msg.responseMeta.model}</span>}
                        {msg.responseMeta?.usage?.totalTokens && <span>· {msg.responseMeta.usage.totalTokens} tokens</span>}
                      </div>
                      <div className="flex items-center gap-2">
                        {msg.failedPrompt && (
                          <button
                            type="button"
                            onClick={() => void submitQuery(msg.failedPrompt!)}
                            className="inline-flex items-center gap-1 text-orange-300 hover:text-orange-200"
                          >
                            <RefreshCw className="w-3 h-3" aria-hidden="true" />
                            <span>Retry</span>
                          </button>
                        )}
                        {msg.isRevealing && (
                          <button
                            type="button"
                            onClick={() => {
                              cancelReveal(msg.id);
                              setMessages(prev => prev.map(message =>
                                message.id === msg.id
                                  ? { ...message, revealedText: message.fullText ?? message.text, isRevealing: false }
                                  : message
                              ));
                            }}
                            aria-label="Show full response"
                            className="inline-flex items-center gap-1 text-orange-300 hover:text-orange-200"
                          >
                            <span>Skip</span>
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => handleCopyMessage(msg.id, msg.text)}
                          aria-label="Copy response text"
                          className="inline-flex items-center gap-1 text-gray-300 hover:text-white"
                        >
                          {copiedId === msg.id ? <Check className="w-3 h-3 text-emerald-400" aria-hidden="true" /> : <Copy className="w-3 h-3" aria-hidden="true" />}
                          <span>{copiedId === msg.id ? 'Copied' : 'Copy'}</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => speakMessage(msg.id, msg.revealedText ?? msg.text)}
                          aria-label={speakingId === msg.id ? 'Stop reading aloud' : 'Read response aloud'}
                          title={speakingId === msg.id ? 'Stop reading aloud' : 'Read response aloud'}
                          className="inline-flex items-center gap-1 text-gray-300 hover:text-white"
                        >
                          <Volume2 className="w-3 h-3" aria-hidden="true" />
                          <span>{speakingId === msg.id ? 'Stop' : 'Listen'}</span>
                        </button>
                      </div>
                    </div>
                  )}

                  {msg.responseMeta && msg.responseMeta.citations.length > 0 && (
                    <div className="mt-2.5 pt-2 border-t border-gray-700/80 space-y-1.5">
                      <div className="text-[10px] font-bold text-orange-400 flex items-center gap-1 uppercase tracking-wider">
                        <BookOpen className="w-3 h-3" aria-hidden="true" />
                        <span>Intern Handbook Citations:</span>
                      </div>
                      {msg.responseMeta.citations.map((c, i) => {
                        const safeHref = sanitizeHttpUrl(c.sourceUrl);
                        return (
                          <div key={i} className="text-[11px] text-gray-300 bg-gray-900/80 p-2 rounded-lg border border-gray-800 space-y-0.5">
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-semibold text-gray-100">
                                {c.title}{c.section ? ` · ${c.section}` : ''}
                              </span>
                              {safeHref && (
                                <a
                                  href={safeHref}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="text-orange-400 hover:underline flex items-center gap-0.5 shrink-0"
                                >
                                  <span>Link</span>
                                  <ExternalLink className="w-2.5 h-2.5" aria-hidden="true" />
                                </a>
                              )}
                            </div>
                            <p className="text-[10px] text-gray-400 line-clamp-2">{c.excerpt}</p>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {msg.responseMeta?.blocked && (
                    <div className="mt-1.5 text-[11px] text-red-400 flex items-center gap-1 font-semibold">
                      <AlertCircle className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>Security Policy Enforced</span>
                    </div>
                  )}
                </div>
                <span className="text-[10px] text-gray-400 mt-1 px-1">{msg.timestamp}</span>
              </div>
            ))}

            {isTyping && (
              <div
                role="status"
                aria-live="polite"
                aria-label="Assistant is thinking"
                className="flex items-center gap-3 text-xs text-gray-200 bg-gray-800/80 p-3 rounded-xl w-56 border border-gray-700/80"
              >
                <span className="flex items-center gap-1" aria-hidden="true">
                  <span className="w-1.5 h-1.5 rounded-full bg-orange-400 ai-thinking-dot"></span>
                  <span className="w-1.5 h-1.5 rounded-full bg-amber-400 ai-thinking-dot"></span>
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 ai-thinking-dot"></span>
                </span>
                <span className="ai-status-shimmer rounded">Thinking…</span>
              </div>
            )}
            <div ref={messagesEndRef} />
          </div>

          <div className="px-3 py-2 bg-gray-900/90 border-t border-gray-800 flex items-center gap-1.5 overflow-x-auto text-[11px]">
            <button
              type="button"
              onClick={() => { setInput('How do I submit task proof?'); inputRef.current?.focus(); }}
              className="px-2.5 py-1 rounded-full bg-gray-800 text-gray-200 hover:text-white border border-gray-700 whitespace-nowrap transition-colors"
            >
              Task Proof
            </button>
            <button
              type="button"
              onClick={() => { setInput('What is the attendance check-in rule?'); inputRef.current?.focus(); }}
              className="px-2.5 py-1 rounded-full bg-gray-800 text-gray-200 hover:text-white border border-gray-700 whitespace-nowrap transition-colors"
            >
              Attendance Rule
            </button>
            <button
              type="button"
              onClick={() => { setInput('How are mentor ratings scored?'); inputRef.current?.focus(); }}
              className="px-2.5 py-1 rounded-full bg-gray-800 text-gray-200 hover:text-white border border-gray-700 whitespace-nowrap transition-colors"
            >
              Grading Rubric
            </button>
            <button
              type="button"
              onClick={() => { setInput('When are cohort standup meetings held?'); inputRef.current?.focus(); }}
              className="px-2.5 py-1 rounded-full bg-gray-800 text-gray-200 hover:text-white border border-gray-700 whitespace-nowrap transition-colors"
            >
              Standup Schedule
            </button>
          </div>

          <form onSubmit={handleSend} className="p-3 bg-[#1f2937] border-t border-gray-700 flex items-center gap-2">
            <label htmlFor="interns-ai-input" className="sr-only">Ask the Interns OS AI Assistant</label>
            <input
              id="interns-ai-input"
              ref={inputRef}
              type="text"
              maxLength={4000}
              value={input}
              onChange={e => setInput(e.target.value)}
              disabled={isTyping}
              placeholder={isListening ? 'Listening... speak now' : 'Ask about intern tasks, attendance, ratings...'}
              className={`flex-1 min-w-0 px-3 py-2 rounded-xl bg-gray-900 border text-xs sm:text-sm text-white placeholder-gray-500 focus:outline-none disabled:opacity-50 transition-colors ${
                isListening ? 'border-red-500/80 ring-1 ring-red-500/40' : 'border-gray-700 focus:border-orange-500'
              }`}
            />
            <button
              type="button"
              onClick={isListening ? stopListening : startListening}
              disabled={isTyping}
              className={`p-2 rounded-full transition-colors shrink-0 ${
                isListening
                  ? 'bg-red-500/20 text-red-400 hover:bg-red-500/30 animate-pulse'
                  : 'text-gray-300 hover:text-white hover:bg-gray-700'
              }`}
              title={isListening ? 'Turn off microphone' : 'Turn on microphone'}
              aria-label={isListening ? 'Turn off microphone' : 'Turn on microphone'}
            >
              {isListening ? <X className="w-5 h-5" /> : <Mic className="w-5 h-5" />}
            </button>
            {isTyping ? (
              <button
                type="button"
                onClick={handleStop}
                className="p-2 sm:p-2.5 rounded-xl bg-red-600 text-white hover:bg-red-500 transition-colors shrink-0 min-h-[40px] min-w-[40px] flex items-center justify-center"
                aria-label="Stop response generation"
              >
                <Square className="w-4 h-4" />
              </button>
            ) : (
              <button
                type="submit"
                disabled={!input.trim()}
                className="p-2 sm:p-2.5 rounded-xl bg-orange-600 text-white hover:bg-orange-500 disabled:opacity-40 disabled:hover:bg-orange-600 transition-colors shrink-0 min-h-[40px] min-w-[40px] flex items-center justify-center"
                aria-label="Send query"
              >
                <Send className="w-4 h-4" />
              </button>
            )}
          </form>

          {speechError && (
            <p className="text-xs text-red-400 px-3 pb-2 bg-[#1f2937]">
              {speechError}
            </p>
          )}
        </div>
      )}
    </div>
  );
};