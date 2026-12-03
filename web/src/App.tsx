import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  AnnotationFavorite,
  CommentLength,
  CompanionComment,
  MangaLocalCache,
  NovelLocalCache,
  ReadingCommentMode,
  ReadingAnnotation,
  ReadingFactCard,
  ReadingMemory,
  ReadingPosition,
  ReadingSession,
  ReadingType,
  SkillCandidate,
  SessionBundle,
  SessionPreferences,
  SourceAvailability,
  SourceManifest,
  TextAnchor
} from "@ss/shared";
import {
  DEFAULT_SESSION_PREFERENCES,
  NOVEL_SEGMENTATION_VERSION,
  novelReadingPositionLabel
} from "@ss/shared";
import {
  askChatGpt,
  callTool,
  fileCapabilities,
  initialToolOutput,
  initialWidgetState,
  requestReaderFullscreen,
  requestReaderInline,
  requestReaderPip,
  ANNOTATION_WRITEBACK_TOOL,
  stageAnnotationWriteback,
  stageLiveReadingWriteback,
  setReadingFrameHeight,
  saveReaderWidgetState,
  sendFollowUpFromUserGesture,
  updateModelContext
} from "./bridge/host.js";
import { syncCurrentContext } from "./bridge/sync-current-context.js";
import { waitForWriteback } from "./bridge/wait-for-writeback.js";
import { CacheSettings } from "./components/CacheSettings.js";
import { BookManagementSheet } from "./components/BookManagementSheet.js";
import { DiaryPreview } from "./components/DiaryPreview.js";
import { MoreActions } from "./components/MoreActions.js";
import { ReadingMemorySheet } from "./components/ReadingMemorySheet.js";
import { SkillForgeSheet } from "./components/SkillForgeSheet.js";
import { SyncChoiceSheet } from "./components/SyncChoiceSheet.js";
import { SyncProgressSheet } from "./components/SyncProgressSheet.js";
import type { PendingCompanionCommentDraft } from "./components/CompanionDock.js";
import { prepareCurrentPageContext } from "./features/manga/image-sync.js";
import { splitNovelText, splitNovelTextForVersion } from "./features/novel/split-text.js";
import { CloudSourceClient } from "./features/source-cloud/cloud-source-client.js";
import type { CloudUploadDiagnostics } from "./features/source-cloud/cloud-source-client.js";
import { getSourceAvailability } from "./features/source-identity/source-availability.js";
import {
  createMangaSourceManifest,
  createNovelSourceManifest
} from "./features/source-identity/source-manifest.js";
import { checkSourceSyncPermission } from "./features/source-identity/sync-guard.js";
import { buildSyncBatches } from "./features/reading-sync/build-batches.js";
import {
  buildBatchChatMessage,
  buildBatchUserNote,
  buildCurrentOnlyWakePrompt,
  buildCurrentOnlyPrompt,
  buildFormalReadingPrompt,
  buildRecentOnlyPrompt
} from "./features/reading-sync/build-messages.js";
import {
  buildLiveReadingWakePrompt,
  buildReadingCommentPrompt
} from "./features/reading-comments/prompt-policy.js";
import { matchesParagraphComment } from "./features/reading-comments/comment-match.js";
import { buildDaddyAnnotationReplyDelivery } from "./features/annotations/reply-fallback.js";
import {
  buildReadingMemoryCapturePrompt,
  parseReadingMemoryCaptureDraft
} from "./features/reading-memory/capture-draft.js";
import {
  buildChapterSnapshot,
  buildSkillForgePrompt,
  parseSkillForgeDraft,
  toPersistedSkillCandidate
} from "./features/skill-forge/skill-forge.js";
import {
  cancelSyncJob,
  getActiveBatch,
  markBatchConfirmed,
  markBatchFailed,
  markBatchSent
} from "./features/reading-sync/job-state.js";
import type { ReadingSyncJob } from "./features/reading-sync/types.js";
import { useLiveReading } from "./hooks/useLiveReading.js";
import { useReadingHostLayout } from "./hooks/useReadingHostLayout.js";
import { Home, type BookshelfItem } from "./pages/Home.js";
import { MangaReader, type MangaPage } from "./pages/MangaReader.js";
import { NovelReader } from "./pages/NovelReader.js";
import { IndexedDbReadingCache } from "./storage/indexeddb-cache.js";

type Screen = "home" | "setup" | "novel" | "manga";
type Overlay = "cache" | "more" | "diary" | "management" | "memory" | "skill-forge" | null;
type ThemeMode = "light" | "dark";
type ImportProgress = {
  stage:
    | "idle"
    | "reading"
    | "ready"
    | "segmenting"
    | "creating_session"
    | "uploading"
    | "saving_manifest"
    | "saving_cache"
    | "done"
    | "failed";
  fileName?: string;
  fileSize?: number;
  decodedTextLength?: number;
  sourceEndpointBasePresent?: boolean;
  uploadStatus?: string;
  sourceId?: string;
  sizeBytes?: number;
  paragraphCount?: number;
  sessionId?: string;
  indexedDbStatus?: "not_started" | "success" | "failure";
  screen?: Screen;
  message?: string;
};
type OpenOutput = {
  bookshelfSessions?: Array<SessionBundle & { cacheState?: string }>;
  recentSessions?: Array<SessionBundle & { cacheState?: string }>;
  sourceEndpointBase?: string;
  readerInstanceId?: string;
};

const cache = new IndexedDbReadingCache();
const DEEP_ANALYSIS_DOCK_TEXT = "已生成长评，可回聊天区查看。";
const MAX_NOVEL_FILE_SIZE = 5 * 1024 * 1024;
const LARGE_NOVEL_TEXTAREA_PREVIEW_BYTES = 2 * 1024 * 1024;
const LARGE_NOVEL_TEXTAREA_PREVIEW_CHARS = 1200;
const ANNOTATION_QUOTE_NOTE_PREFIX = "__ss_annotation_v24__:";
const ANNOTATION_REPLY_CONTENT_PREFIX = "__ss_annotation_reply_v24__:";
const ANNOTATION_FAVORITE_COMPAT_CONTENT_PREFIX = "__ss_annotation_favorite_v32__:";
const READING_MEMORY_COMPAT_CONTENT_PREFIX = "__ss_reading_memory_v32__:";
const READING_FACT_COMPAT_CONTENT_PREFIX = "__ss_reading_fact_v32__:";
const SKILL_CANDIDATE_COMPAT_CONTENT_PREFIX = "__ss_skill_candidate_v33__:";
function callCompatSaveQuote(input: {
  sessionId: string;
  position: ReadingPosition;
  kind: "favorite" | "memory" | "fact" | "skill-candidate";
  payload: Record<string, unknown>;
  operationId: string;
}) {
  const prefix = input.kind === "favorite"
    ? ANNOTATION_FAVORITE_COMPAT_CONTENT_PREFIX
    : input.kind === "memory"
      ? READING_MEMORY_COMPAT_CONTENT_PREFIX
      : input.kind === "fact"
        ? READING_FACT_COMPAT_CONTENT_PREFIX
        : SKILL_CANDIDATE_COMPAT_CONTENT_PREFIX;
  return callTool("save_quote", {
    sessionId: input.sessionId,
    position: input.position,
    content: `${prefix}${JSON.stringify(input.payload)}`,
    operationId: input.operationId
  });
}

export function App() {
  const initial = initialToolOutput<OpenOutput>();
  const sourceEndpointBase = initial?.sourceEndpointBase ?? deriveSourceEndpointBase();
  const cloudSourceClient = useMemo(
    () => new CloudSourceClient(sourceEndpointBase, undefined, callTool),
    [sourceEndpointBase]
  );
  const [restoredWidgetState] = useState(() => initialWidgetState());
  const [themeMode, setThemeMode] = useState<ThemeMode>(() => readInitialTheme());
  const [screen, setScreen] = useState<Screen>(() =>
    restoredWidgetState?.screen === "novel" || restoredWidgetState?.screen === "manga"
      ? restoredWidgetState.screen
      : "home"
  );
  const [setupType, setSetupType] = useState<ReadingType>("novel");
  const [existingSession, setExistingSession] = useState<ReadingSession | null>(null);
  const [title, setTitle] = useState("");
  const [sourceText, setSourceText] = useState("");
  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);
  const [remembered, setRemembered] = useState(false);
  const [recent, setRecent] = useState<BookshelfItem[]>(
    () =>
      (initial?.bookshelfSessions ?? initial?.recentSessions ?? []).map(
        ({ cacheState: _cacheState, ...item }) => ({
          ...item,
          sourceAvailability: "unknown" as const
        })
      )
  );
  const [sessionBundle, setSessionBundle] = useState<SessionBundle | null>(null);
  const [chunks, setChunks] = useState<string[]>([]);
  const [mangaPages, setMangaPages] = useState<MangaPage[]>([]);
  const [pageDescription, setPageDescription] = useState("");
  const [userNote, setUserNote] = useState("");
  const [overlay, setOverlay] = useState<Overlay>(null);
  const [diaryContext, setDiaryContext] = useState<any>(null);
  const [diaryText, setDiaryText] = useState("");
  const [diaryLoading, setDiaryLoading] = useState(false);
  const [toast, setToast] = useState("");
  const [preferenceSaving, setPreferenceSaving] = useState(false);
  const [companionComments, setCompanionComments] = useState<CompanionComment[]>([]);
  const [companionLoading, setCompanionLoading] = useState(false);
  const [companionError, setCompanionError] = useState("");
  const [annotations, setAnnotations] = useState<ReadingAnnotation[]>([]);
  const [annotationFavorites, setAnnotationFavorites] = useState<AnnotationFavorite[]>([]);
  const [managedFavorites, setManagedFavorites] = useState<AnnotationFavorite[]>([]);
  const [annotationsLoading, setAnnotationsLoading] = useState(false);
  const [annotationsError, setAnnotationsError] = useState("");
  const [annotationSaving, setAnnotationSaving] = useState(false);
  const [readingMemories, setReadingMemories] = useState<ReadingMemory[]>([]);
  const [readingFacts, setReadingFacts] = useState<ReadingFactCard[]>([]);
  const [memoryLoading, setMemoryLoading] = useState(false);
  const [skillCandidates, setSkillCandidates] = useState<SkillCandidate[]>([]);
  const [skillForgeLoading, setSkillForgeLoading] = useState(false);
  const [pendingDaddyAnnotationIds, setPendingDaddyAnnotationIds] = useState<Set<string>>(
    () => new Set()
  );
  const [pendingCommentDraft, setPendingCommentDraft] =
    useState<PendingCompanionCommentDraft | null>(null);
  const [pendingCommentSaving, setPendingCommentSaving] = useState(false);
  const [manualSaveRevision, setManualSaveRevision] = useState(0);
  const [startReadingInFlight, setStartReadingInFlight] = useState(false);
  const [importProgress, setImportProgress] = useState<ImportProgress>({ stage: "idle" });
  const [readerImmersive, setReaderImmersive] = useState(
    restoredWidgetState?.immersive ?? false
  );
  const [fullscreenRequestInFlight, setFullscreenRequestInFlight] = useState(false);
  const [widgetCollapsed, setWidgetCollapsed] = useState(
    restoredWidgetState?.collapsed ?? false
  );
  const [syncRequestInFlight, setSyncRequestInFlight] = useState(false);
  const [managedBook, setManagedBook] = useState<BookshelfItem | null>(null);
  const [historyComments, setHistoryComments] = useState<CompanionComment[]>([]);
  const [historyCursor, setHistoryCursor] = useState<string | undefined>();
  const [historyLoading, setHistoryLoading] = useState(false);
  const [syncChoiceOpen, setSyncChoiceOpen] = useState(false);
  const [syncJob, setSyncJob] = useState<ReadingSyncJob | null>(null);
  const [sourceAvailability, setSourceAvailability] =
    useState<SourceAvailability>("unknown");
  const [readerScrollTop, setReaderScrollTop] = useState(restoredWidgetState?.scrollTop ?? 0);
  const restoreAttempted = useRef(false);
  const syncJobRef = useRef<ReadingSyncJob | null>(null);
  const companionVersionRef = useRef<string | null>(null);
  const companionRequestRevisionRef = useRef(0);
  const annotationVersionRef = useRef<string | null>(null);
  const gestureLiveReadingDeliveriesRef = useRef(new Map<number, Promise<boolean>>());
  const fullscreenConfirmedRef = useRef(false);
  const hostLayout = useReadingHostLayout();
  const manualCompanionDraft = useMemo<PendingCompanionCommentDraft | null>(() => {
    if (!sessionBundle) return null;
    const preferences = sessionBundle.session.sessionPreferences;
    const position = sessionBundle.session.userCurrentPosition;
    return {
      position,
      mode: preferences.readingCommentMode,
      length: preferences.commentLength,
      source: "manual_save",
      operationId: `manual-save-${sessionBundle.session.id}-${position.kind}-${position.index}-${manualSaveRevision}`
    };
  }, [manualSaveRevision, sessionBundle]);
  const companionDraftForSave = pendingCommentDraft ?? manualCompanionDraft;

  const applyLiveReadingState = useCallback((
    sessionId: string,
    value: unknown
  ) => {
    if (!value || typeof value !== "object") return;
    const state = value as Record<string, unknown>;
    setSessionBundle((current) => {
      if (current?.session.id !== sessionId) return current;
      const userIndex = current.session.userCurrentPosition.index;
      const incomingAssistant = Object.prototype.hasOwnProperty.call(
        state,
        "assistantSyncedPosition"
      )
        ? (state.assistantSyncedPosition as ReadingPosition | null) ?? null
        : undefined;
      return {
        ...current,
        session: {
          ...current.session,
          ...(Object.prototype.hasOwnProperty.call(state, "assistantSyncedPosition")
            ? {
                assistantSyncedPosition:
                  incomingAssistant && incomingAssistant.index <= userIndex
                    ? incomingAssistant
                    : null
              }
            : {}),
          ...(typeof state.liveReadingStartIndex === "number"
            ? { liveReadingStartIndex: state.liveReadingStartIndex }
            : {}),
          ...(Array.isArray(state.pendingLiveReadingPositions)
            ? {
                pendingLiveReadingPositions:
                  (state.pendingLiveReadingPositions as ReadingPosition[])
                    .filter((position) => position.index <= userIndex)
              }
            : {}),
          ...(Array.isArray(state.pendingAnnotationReplies)
            ? {
                pendingAnnotationReplies:
                  state.pendingAnnotationReplies as ReadingSession["pendingAnnotationReplies"]
              }
            : {})
        }
      };
    });
  }, []);

  const loadCompanionComments = useCallback(async (sessionId: string, background = false) => {
    const requestRevision = ++companionRequestRevisionRef.current;
    if (!background) setCompanionLoading(true);
    try {
      const result = await callTool("list_companion_comments", {
        sessionId,
        scope: "recent",
        limit: 20,
        ...(background && companionVersionRef.current
          ? { knownVersion: companionVersionRef.current }
          : {})
      });
      if (requestRevision !== companionRequestRevisionRef.current) return;
      applyLiveReadingState(
        sessionId,
        result.structuredContent?.liveReadingState
      );
      if (result.structuredContent?.unchanged === true) {
        const version = result.structuredContent?.version;
        if (typeof version === "string") companionVersionRef.current = version;
        setCompanionError("");
        return;
      }
      if (!Array.isArray(result.structuredContent?.comments)) {
        if (!background) setCompanionError("短评暂时没有读取成功。");
        return;
      }
      const version = result.structuredContent?.version;
      if (typeof version === "string") companionVersionRef.current = version;
      const comments = result.structuredContent.comments as CompanionComment[];
      setCompanionComments(
        comments
          .filter(
            (comment) =>
              comment.sessionId === sessionId &&
              comment.inRecent === true
          )
          .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
          .slice(0, 20)
      );
      setCompanionError("");
    } catch {
      if (requestRevision === companionRequestRevisionRef.current && !background) {
        setCompanionError("短评暂时没有读取成功。");
      }
    } finally {
      if (requestRevision === companionRequestRevisionRef.current) {
        setCompanionLoading(false);
      }
    }
  }, [applyLiveReadingState]);

  const loadAnnotations = useCallback(
    async (sessionId: string, positionIndex: number, background = false) => {
      if (!background) setAnnotationsLoading(true);
      try {
        const result = await callTool("list_companion_comments", {
          sessionId,
          scope: "recent",
          positionIndex,
          limit: 1,
          ...(background && annotationVersionRef.current
            ? { knownVersion: annotationVersionRef.current }
            : {})
        });
        const version = result.structuredContent?.version;
        if (typeof version === "string") annotationVersionRef.current = version;
        applyLiveReadingState(
          sessionId,
          result.structuredContent?.liveReadingState
        );
        if (result.structuredContent?.unchanged === true) {
          setAnnotationsError("");
          return;
        }
        const next = Array.isArray(result.structuredContent?.annotations)
          ? (result.structuredContent.annotations as ReadingAnnotation[])
          : [];
        setAnnotations(
          next.filter(
            (annotation) =>
              annotation.sessionId === sessionId &&
              annotation.position.index === positionIndex
          )
        );
        setPendingDaddyAnnotationIds((current) => {
          const pending = new Set(current);
          for (const annotation of next) {
            if (annotation.messages.at(-1)?.author === "assistant") {
              pending.delete(annotation.id);
            }
          }
          return pending.size === current.size ? current : pending;
        });
        setAnnotationsError("");
      } catch {
        if (!background) {
          setAnnotations([]);
          setAnnotationsError("书边批注暂时没有读取成功。");
        }
      } finally {
        if (!background) setAnnotationsLoading(false);
      }
    },
    [applyLiveReadingState]
  );

  const loadAnnotationFavorites = useCallback(async (sessionId: string) => {
    try {
      const result = await callTool("list_companion_comments", {
        sessionId,
        scope: "recent",
        limit: 1
      });
      const favorites = Array.isArray(result.structuredContent?.favorites)
        ? (result.structuredContent.favorites as AnnotationFavorite[])
        : [];
      setAnnotationFavorites(favorites);
      return favorites;
    } catch {
      setAnnotationFavorites([]);
      return [];
    }
  }, []);

  const loadReadingMemory = useCallback(async (sessionId: string) => {
    setMemoryLoading(true);
    try {
      const result = await callTool("list_companion_comments", {
        sessionId,
        scope: "recent",
        limit: 1
      });
      setReadingMemories(
        Array.isArray(result.structuredContent?.memories)
          ? (result.structuredContent.memories as ReadingMemory[])
          : []
      );
      setReadingFacts(
        Array.isArray(result.structuredContent?.facts)
          ? (result.structuredContent.facts as ReadingFactCard[])
          : []
      );
    } catch {
      setToast("长期阅读记忆暂时没有读取成功。");
    } finally {
      setMemoryLoading(false);
    }
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = themeMode;
    try {
      window.localStorage.setItem("ss-reading-theme", themeMode);
    } catch {
      // Theme persistence is a convenience; reading still works without storage.
    }
  }, [themeMode]);

  useEffect(() => {
    const sessionId = sessionBundle?.session.id;
    const reading = screen === "novel" || screen === "manga";
    const setupVerification = screen === "setup" && !!sessionId;
    if (!sessionId || (!reading && !setupVerification)) {
      companionRequestRevisionRef.current += 1;
      setCompanionComments([]);
      setCompanionError("");
      setPendingCommentDraft(null);
      return;
    }
    setCompanionComments([]);
    setPendingCommentDraft(null);
    companionVersionRef.current = null;
    void loadCompanionComments(sessionId);
    const timer = window.setInterval(() => {
      void loadCompanionComments(sessionId, true);
    }, 4_000);
    return () => window.clearInterval(timer);
  }, [loadCompanionComments, screen, sessionBundle?.session.id]);

  useEffect(() => {
    const sessionId = sessionBundle?.session.id;
    const positionIndex = sessionBundle?.session.userCurrentPosition.index;
    if (screen !== "novel" || !sessionId || !positionIndex) {
      setAnnotations([]);
      setAnnotationsError("");
      setPendingDaddyAnnotationIds(new Set());
      return;
    }
    annotationVersionRef.current = null;
    void loadAnnotations(sessionId, positionIndex);
    const timer = window.setInterval(() => {
      void loadAnnotations(sessionId, positionIndex, true);
    }, 4_000);
    return () => window.clearInterval(timer);
  }, [loadAnnotations, screen, sessionBundle?.session.id, sessionBundle?.session.userCurrentPosition.index]);

  useEffect(() => {
    const sessionId = sessionBundle?.session.id;
    if (screen !== "novel" || !sessionId) {
      setAnnotationFavorites([]);
      return;
    }
    void loadAnnotationFavorites(sessionId);
  }, [loadAnnotationFavorites, screen, sessionBundle?.session.id]);

  useEffect(() => {
    if (!readerImmersive) return;
    const viewport = window.visualViewport;
    if (!viewport) return;
    const baselineHeight = viewport.height;
    const onResize = () => {
      if (baselineHeight - viewport.height > 180) {
        setReaderImmersive(false);
        void requestReaderInline();
      }
    };
    viewport.addEventListener("resize", onResize);
    return () => viewport.removeEventListener("resize", onResize);
  }, [readerImmersive]);

  useEffect(() => {
    if (screen !== "novel" && screen !== "manga") return;
    setOverlay(null);
    setSyncChoiceOpen(false);
  }, [hostLayout.revision]);

  useEffect(() => {
    if (screen !== "home") return;
    let cancelled = false;
    Promise.all(
      recent.map(async (item) => {
        const local = await cache.get(item.session.id).catch(() => null);
        let session = item.session;
        if (local && !session.sourceManifest) {
          await callTool("set_source_manifest", {
            sessionId: session.id,
            sourceManifest: local.metadata.sourceManifest
          }).catch(() => undefined);
          session = {
            ...session,
            sourceManifest: local.metadata.sourceManifest
          };
        }
        let sourceAvailability = getSourceAvailability(
          session.sourceManifest ?? null,
          local?.metadata.sourceManifest ?? null
        );
        return {
          ...item,
          session,
          sourceAvailability
        };
      })
    ).then((items) => {
      if (!cancelled) {
        setRecent((current) =>
          items.filter((item) =>
            current.some((candidate) => candidate.session.id === item.session.id)
          )
        );
      }
    });
    return () => {
      cancelled = true;
    };
  }, [recent.length, screen]);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(""), 2600);
    return () => window.clearTimeout(timer);
  }, [toast]);

  useEffect(() => {
    document.documentElement.dataset.widgetCollapsed = String(widgetCollapsed);
    if (hostLayout.displayMode !== "inline") return;
    void setReadingFrameHeight(widgetCollapsed ? 76 : hostLayout.inlineHeight);
  }, [hostLayout.displayMode, hostLayout.inlineHeight, widgetCollapsed]);

  useEffect(() => {
    return () => mangaPages.forEach((page) => URL.revokeObjectURL(page.url));
  }, [mangaPages]);

  const position = sessionBundle?.session.userCurrentPosition;

  useEffect(() => {
    if (hostLayout.displayMode === "fullscreen") {
      fullscreenConfirmedRef.current = true;
      return;
    }
    if (
      !readerImmersive ||
      fullscreenRequestInFlight ||
      !hostLayout.hasExplicitDisplayMode
    ) return;

    // Mobile ChatGPT can return a fullscreen widget to the inline conversation
    // when a follow-up starts or completes. Do not leave the reader styled as
    // fullscreen inside the smaller iframe: that creates the flattened,
    // untappable card seen on iOS. A short grace period lets a fresh fullscreen
    // request receive its host-context event without immediately cancelling it.
    const delay = fullscreenConfirmedRef.current ? 0 : 800;
    const timeout = window.setTimeout(() => {
      fullscreenConfirmedRef.current = false;
      setReaderImmersive(false);
      if (!sessionBundle || !position) return;
      saveReaderWidgetState({
        screen,
        sessionId: sessionBundle.session.id,
        positionIndex: position.index,
        scrollTop: readerScrollTop,
        immersive: false,
        collapsed: widgetCollapsed
      });
    }, delay);
    return () => window.clearTimeout(timeout);
  }, [
    fullscreenRequestInFlight,
    hostLayout.displayMode,
    hostLayout.hasExplicitDisplayMode,
    position?.index,
    readerImmersive,
    readerScrollTop,
    screen,
    sessionBundle?.session.id,
    widgetCollapsed
  ]);

  useEffect(() => {
    if ((screen === "novel" || screen === "manga") && !sessionBundle) return;
    saveReaderWidgetState({
      screen,
      collapsed: widgetCollapsed,
      ...(sessionBundle ? { sessionId: sessionBundle.session.id } : {}),
      ...(position ? { positionIndex: position.index } : {}),
      ...(screen === "novel" || screen === "manga"
        ? { scrollTop: readerScrollTop, immersive: readerImmersive }
        : {})
    });
  }, [screen, sessionBundle?.session.id, position?.index, readerScrollTop, readerImmersive, widgetCollapsed]);

  function begin(type: ReadingType) {
    setSessionBundle(null);
    setCompanionComments([]);
    setCompanionError("");
    setExistingSession(null);
    setSetupType(type);
    setTitle("");
    setSourceText("");
    setSelectedFiles([]);
    setRemembered(true);
    setSourceAvailability("unknown");
    setScreen("setup");
  }

  async function continueReading(item: BookshelfItem) {
    let nextItem = item;
    const [local, freshStateResult] = await Promise.all([
      cache.get(item.session.id).catch(() => undefined),
      callTool("list_companion_comments", {
        sessionId: item.session.id,
        scope: "recent",
        limit: 1
      }).catch(() => undefined)
    ]);
    const liveReadingState = freshStateResult?.structuredContent?.liveReadingState;
    const freshPosition = readReadingPosition(
      liveReadingState && typeof liveReadingState === "object"
        ? (liveReadingState as Record<string, unknown>).userCurrentPosition
        : undefined
    );
    if (freshPosition) {
      const updatedAt =
        liveReadingState &&
        typeof liveReadingState === "object" &&
        typeof (liveReadingState as Record<string, unknown>).updatedAt === "string"
          ? (liveReadingState as Record<string, unknown>).updatedAt as string
          : item.session.updatedAt;
      nextItem = {
        ...item,
        session: {
          ...item.session,
          userCurrentPosition: freshPosition,
          updatedAt
        }
      };
    } else if (
      restoredWidgetState?.sessionId === item.session.id &&
      typeof restoredWidgetState.positionIndex === "number"
    ) {
      const total = item.session.type === "novel"
        ? local && "chunks" in local ? local.chunks.length : item.session.userCurrentPosition.total
        : local && "pages" in local ? local.pages.length : item.session.userCurrentPosition.total;
      const safeIndex = Math.max(
        1,
        Math.min(
          restoredWidgetState.positionIndex,
          typeof total === "number" && total > 0 ? total : restoredWidgetState.positionIndex
        )
      );
      const localChunks = local && "chunks" in local ? local.chunks : undefined;
      nextItem = {
        ...item,
        session: {
          ...item.session,
          userCurrentPosition: makePosition(
            item.session.type,
            safeIndex,
            total,
            localChunks
          )
        }
      };
    }
    if (local && !item.session.sourceManifest) {
      await callTool("set_source_manifest", {
        sessionId: item.session.id,
        sourceManifest: local.metadata.sourceManifest
      });
      nextItem = {
        ...nextItem,
        session: {
          ...nextItem.session,
          sourceManifest: local.metadata.sourceManifest
        }
      };
    }
    setSessionBundle(nextItem);
    const availability = getSourceAvailability(
      nextItem.session.sourceManifest ?? null,
      local === null ? null : local?.metadata.sourceManifest
    );
    setSourceAvailability(availability);
    if (
      local &&
      "chunks" in local &&
      availability === "segmentation_mismatch" &&
      nextItem.session.sourceManifest &&
      nextItem.session.sourceManifest.contentHash === local.metadata.sourceManifest.contentHash &&
      nextItem.session.sourceManifest.segmentationVersion === NOVEL_SEGMENTATION_VERSION
    ) {
      const migratedChunks = splitNovelText(local.sourceText);
      if (migratedChunks.length === nextItem.session.sourceManifest.paragraphCount) {
        await rememberNovel(
          nextItem.session,
          local.sourceText,
          migratedChunks,
          nextItem.session.sourceManifest
        );
        setChunks(migratedChunks);
        setSourceText(local.sourceText);
        setRemembered(true);
        setSourceAvailability("available_local");
        setScreen("novel");
        setToast(`已按原章节重新排好：${local.chunks.length} 段变为 ${migratedChunks.length} 章，旧记录都还在。`);
        return;
      }
    }
    if (local && "chunks" in local && (availability === "available_local" || availability === "unknown")) {
      if (
        local.metadata.sourceManifest.segmentationVersion < NOVEL_SEGMENTATION_VERSION &&
        local.metadata.sourceManifest.cloudSync.enabled
      ) {
        try {
          const migration = await callTool("migrate_novel_segmentation", {
            sessionId: nextItem.session.id
          });
          if (migration.structuredContent?.migrated === true) {
            const migratedChunks = splitNovelText(local.sourceText);
            const migratedManifest = migration.structuredContent.sourceManifest as SourceManifest;
            const migratedSession: ReadingSession = {
              ...nextItem.session,
              sourceManifest: migratedManifest,
              userCurrentPosition: migration.structuredContent.userCurrentPosition as ReadingPosition,
              assistantSyncedPosition:
                (migration.structuredContent.assistantSyncedPosition as ReadingPosition | null | undefined) ?? null,
              pendingLiveReadingPositions: []
            };
            const migratedBundle = { ...nextItem, session: migratedSession };
            await rememberNovel(migratedSession, local.sourceText, migratedChunks, migratedManifest);
            setSessionBundle(migratedBundle);
            setChunks(migratedChunks);
            setSourceText(local.sourceText);
            setRemembered(true);
            setSourceAvailability("available_local");
            setScreen("novel");
            setToast(`已按原章节重新排好：${local.chunks.length} 段变为 ${migratedChunks.length} 章，旧记录都还在。`);
            return;
          }
        } catch {
          setToast("这次没有自动改动旧书，仍按原来的分段继续读。" );
        }
      }
      setChunks(local.chunks);
      setSourceText(local.sourceText);
      setRemembered(true);
      setScreen("novel");
      return;
    }
    if (local && "pages" in local && (availability === "available_local" || availability === "unknown")) {
      setMangaPages(
        local.pages.map((page) => ({
          file: new File([page.blob], page.fileName, { type: page.mimeType }),
          url: URL.createObjectURL(page.blob)
        }))
      );
      setRemembered(true);
      setScreen("manga");
      return;
    }
    if (availability === "available_cloud") {
      setSourceAvailability("restoring_from_cloud");
      setToast("正在从云端取回这本书，只恢复你点开的这一部。" );
      try {
        if (nextItem.session.type === "novel") {
          const restored = await cloudSourceClient.restoreNovelSource({
            sessionId: nextItem.session.id
          });
          let restoredChunks = splitNovelTextForVersion(
            restored.sourceText,
            restored.sourceManifest.segmentationVersion
          );
          let restoredManifest = restored.sourceManifest;
          let restoredSession: ReadingSession = {
            ...nextItem.session,
            sourceManifest: restoredManifest
          };
          if (restoredManifest.segmentationVersion < NOVEL_SEGMENTATION_VERSION) {
            try {
              const migration = await callTool("migrate_novel_segmentation", {
                sessionId: nextItem.session.id
              });
              if (migration.structuredContent?.migrated === true) {
                restoredChunks = splitNovelText(restored.sourceText);
                restoredManifest = migration.structuredContent.sourceManifest as SourceManifest;
                restoredSession = {
                  ...restoredSession,
                  sourceManifest: restoredManifest,
                  userCurrentPosition: migration.structuredContent.userCurrentPosition as ReadingPosition,
                  assistantSyncedPosition:
                    (migration.structuredContent.assistantSyncedPosition as ReadingPosition | null | undefined) ?? null,
                  pendingLiveReadingPositions: []
                };
              }
            } catch {
              // A failed migration must never block restoring the existing book.
            }
          }
          const localManifest = {
            ...restoredManifest,
            paragraphCount: restoredChunks.length
          };
          if (
            getSourceAvailability(restoredManifest, localManifest) !==
            "available_local"
          ) {
            throw new Error("Restored source did not match its manifest");
          }
          const restoredBundle = { ...nextItem, session: restoredSession };
          await rememberNovel(
            restoredSession,
            restored.sourceText,
            restoredChunks,
            restoredManifest
          );
          setSessionBundle(restoredBundle);
          setChunks(restoredChunks);
          setSourceText(restored.sourceText);
          setRemembered(true);
          setSourceAvailability("available_local");
          setScreen("novel");
          setToast("云端正文已经恢复，可以继续读啦。" );
          return;
        }
        if (!nextItem.session.sourceManifest) throw new Error("Missing source manifest");
        const pages = await restoreMangaPages(nextItem.session, cloudSourceClient);
        await rememberManga(
          nextItem.session,
          pages.map((page) => page.file),
          nextItem.session.sourceManifest
        );
        setMangaPages(pages);
        setRemembered(true);
        setSourceAvailability("available_local");
        setScreen("manga");
        setToast("云端漫画已经恢复，可以继续读啦。" );
        return;
      } catch {
        setSourceAvailability("cloud_restore_failed");
        setRecent((items) =>
          items.map((candidate) =>
            candidate.session.id === nextItem.session.id
              ? { ...candidate, sourceAvailability: "cloud_restore_failed" }
              : candidate
          )
        );
        setSessionBundle(null);
        setScreen("home");
        setToast("这次云端恢复没有成功，可以重试或重新导入正文。" );
        return;
      }
    }
    setExistingSession(nextItem.session);
    setTitle(nextItem.session.title);
    setSetupType(nextItem.session.type);
    setRemembered(true);
    setScreen("setup");
    setToast(
      availability === "mismatch" || availability === "segmentation_mismatch"
        ? "当前设备的正文版本与原 session 不一致，已停止自动同步。请重新导入正确版本。"
        : nextItem.session.type === "novel"
        ? `正文缓存已丢失。上次看到${nextItem.session.userCurrentPosition.label}，请重新粘贴正文继续。`
        : `漫画图片缓存不可用。上次看到${nextItem.session.userCurrentPosition.label}，请重新导入漫画图片继续。`
    );
  }

  function prepareReimport(item: BookshelfItem) {
    setSessionBundle(item);
    setSourceAvailability(item.sourceAvailability);
    setExistingSession(item.session);
    setTitle(item.session.title);
    setSetupType(item.session.type);
    setSourceText("");
    setSelectedFiles([]);
    setRemembered(true);
    setScreen("setup");
    setToast(sourceReimportMessage(item.sourceAvailability, item.session.type));
  }

  async function openBookManagement(item: BookshelfItem) {
    setManagedBook(item);
    setHistoryComments([]);
    setManagedFavorites([]);
    setHistoryCursor(undefined);
    setOverlay("management");
    const [, favorites] = await Promise.all([
      loadMoreCommentHistory(item.session.id, undefined, true),
      loadAnnotationFavorites(item.session.id)
    ]);
    setManagedFavorites(favorites);
  }

  async function openFullscreenReader() {
    if (!sessionBundle || !position) return;
    const saveFullscreenIntent = (immersive: boolean) =>
      saveReaderWidgetState({
        screen,
        sessionId: sessionBundle.session.id,
        positionIndex: position.index,
        scrollTop: readerScrollTop,
        immersive
      });
    if (readerImmersive) {
      fullscreenConfirmedRef.current = false;
      saveFullscreenIntent(false);
      setReaderImmersive(false);
      await requestReaderInline();
      return;
    }
    fullscreenConfirmedRef.current = false;
    setFullscreenRequestInFlight(true);
    saveFullscreenIntent(true);
    setReaderImmersive(true);
    try {
      const supported = await requestReaderFullscreen();
      if (!supported) {
        saveFullscreenIntent(false);
        setReaderImmersive(false);
        setToast("无法进入全屏阅读，请重试。");
      }
    } finally {
      setFullscreenRequestInFlight(false);
    }
  }

  async function collapseReaderWidget() {
    setOverlay(null);
    fullscreenConfirmedRef.current = false;
    setReaderImmersive(false);
    setWidgetCollapsed(true);
    await requestReaderInline();
  }

  function storeSyncJob(job: ReadingSyncJob) {
    syncJobRef.current = job;
    setSyncJob(job);
  }

  function clearSyncJobState() {
    syncJobRef.current = null;
    setSyncJob(null);
  }

  async function loadMoreCommentHistory(
    sessionId = managedBook?.session.id,
    cursor = historyCursor,
    replace = false
  ) {
    if (!sessionId || historyLoading) return;
    setHistoryLoading(true);
    try {
      const result = await callTool("list_companion_comments", {
        sessionId,
        scope: "history",
        limit: 20,
        ...(cursor ? { cursor } : {})
      });
      const comments = Array.isArray(result.structuredContent?.comments)
        ? (result.structuredContent.comments as CompanionComment[]).filter(
            (comment) => comment.sessionId === sessionId && comment.inHistory
          )
        : [];
      setHistoryComments((current) => (replace ? comments : [...current, ...comments]));
      setHistoryCursor(
        result.structuredContent?.nextCursor as string | undefined
      );
    } catch {
      setToast("Daddy评论历史暂时没有读取成功。");
    } finally {
      setHistoryLoading(false);
    }
  }

  async function renameManagedBook(title: string) {
    if (!managedBook) return;
    try {
      const result = await callTool("rename_reading_session", {
        sessionId: managedBook.session.id,
        title
      });
      const session = result.structuredContent?.session as ReadingSession | undefined;
      if (!session) throw new Error("Missing renamed session");
      updateBookshelfSession(session);
      setManagedBook((current) => current ? { ...current, session } : current);
      setToast("书名已经改好啦。");
    } catch {
      setToast("书名没有保存成功，请重试。");
    }
  }

  async function setManagedBookStatus(status: "active" | "completed") {
    if (!managedBook) return;
    try {
      const result = await callTool("set_reading_session_status", {
        sessionId: managedBook.session.id,
        status
      });
      const session = result.structuredContent?.session as ReadingSession | undefined;
      if (!session) throw new Error("Missing updated session");
      updateBookshelfSession(session);
      setManagedBook((current) => current ? { ...current, session } : current);
      setToast(status === "completed" ? "已经标记为完成。" : "已经恢复为阅读中。");
    } catch {
      setToast("作品状态没有更新成功，请重试。");
    }
  }

  async function clearManagedComments(scope: "recent" | "history") {
    if (!managedBook) return;
    try {
      await callTool("clear_companion_comments", {
        sessionId: managedBook.session.id,
        scope
      });
      if (scope === "recent") {
        setRecent((items) =>
          items.map((item) =>
            item.session.id === managedBook.session.id
              ? { ...item, latestComment: undefined }
              : item
          )
        );
      } else {
        setHistoryComments([]);
        setHistoryCursor(undefined);
      }
      setToast(scope === "recent" ? "最近短评已清除。" : "历史短评已清除。");
    } catch {
      setToast("短评没有清除成功，请重试。");
    }
  }

  async function deleteManagedBook(options: {
    deleteCloudSource: boolean;
    deleteLocalCache: boolean;
  }) {
    if (!managedBook) return;
    const sessionId = managedBook.session.id;
    try {
      const result = await callTool("delete_reading_session", {
        sessionId,
        operationId: crypto.randomUUID(),
        ...(options.deleteCloudSource ? { deleteCloudSource: true } : {})
      });
      const cloudSourceDeleteError = result.structuredContent?.cloudSourceDeleteError;
      setRecent((items) => items.filter((item) => item.session.id !== sessionId));
      setManagedBook(null);
      setOverlay(null);
      if (options.deleteLocalCache) {
        try {
          await cache.remove(sessionId);
          await cache.removeSyncJob(sessionId).catch(() => undefined);
          setToast(
            cloudSourceDeleteError
              ? "云端阅读数据已删除，但云端正文副本删除失败；本设备正文缓存已删除。"
              : options.deleteCloudSource
                ? "云端阅读数据、云端正文副本和本设备正文缓存都已删除。"
                : "云端阅读数据和本设备正文缓存都已删除。"
          );
        } catch {
          setToast(
            cloudSourceDeleteError
              ? "云端阅读数据已删除，但云端正文副本删除失败；本设备正文缓存清除失败。"
              : "云端阅读数据已删除，但本设备正文缓存清除失败。"
          );
        }
      } else {
        setToast(
          cloudSourceDeleteError
            ? "云端阅读数据已删除，但云端正文副本删除失败；本设备正文缓存仍保留。"
            : options.deleteCloudSource
              ? "云端阅读数据和云端正文副本已删除，本设备正文缓存仍保留。"
              : "云端阅读数据已删除，本设备正文缓存仍保留。"
        );
      }
    } catch {
      setToast("这本书没有删除成功，请重试。");
    }
  }

  function updateBookshelfSession(session: ReadingSession) {
    setRecent((items) =>
      items.map((item) =>
        item.session.id === session.id ? { ...item, session } : item
      )
    );
    setSessionBundle((current) =>
      current?.session.id === session.id ? { ...current, session } : current
    );
  }

  function importNovelFile(file: File | undefined) {
    if (!file) return;
    if (!/\.(txt|md|markdown)$/i.test(file.name)) {
      setToast("目前只支持 TXT / Markdown 文档。");
      setImportProgress({
        stage: "failed",
        fileName: file.name,
        fileSize: file.size,
        sourceEndpointBasePresent: Boolean(sourceEndpointBase),
        screen,
        message: "不支持的文件格式"
      });
      return;
    }
    if (file.size > MAX_NOVEL_FILE_SIZE) {
      setToast("文档超过 5 MB，请拆分后再导入。");
      setImportProgress({
        stage: "failed",
        fileName: file.name,
        fileSize: file.size,
        sourceEndpointBasePresent: Boolean(sourceEndpointBase),
        screen,
        message: "文件超过 5 MB"
      });
      return;
    }

    setImportProgress({
      stage: "reading",
      fileName: file.name,
      fileSize: file.size,
      sourceEndpointBasePresent: Boolean(sourceEndpointBase),
      screen,
      message: "正在读取文件"
    });
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result;
      if (typeof result !== "string") {
        setToast("读取失败，请确认文件是 UTF-8 文本，或改用复制粘贴。");
        setImportProgress((current) => ({
          ...current,
          stage: "failed",
          screen,
          message: "读取失败"
        }));
        return;
      }
      if (!result.trim()) {
        setSourceText("");
        setToast("文档解析为空，请确认是 UTF-8 文本，或改用复制粘贴。");
        setImportProgress((current) => ({
          ...current,
          stage: "failed",
          decodedTextLength: result.length,
          screen,
          message: "解析为空"
        }));
        return;
      }
      setSourceText(result);
      setTitle((current) => current.trim() || file.name.replace(/\.(txt|md|markdown)$/i, ""));
      setImportProgress((current) => ({
        ...current,
        stage: "ready",
        decodedTextLength: result.length,
        sourceEndpointBasePresent: Boolean(sourceEndpointBase),
        screen,
        message: file.size > LARGE_NOVEL_TEXTAREA_PREVIEW_BYTES ? "大文件已读取，准备分段" : "文档已读取"
      }));
      setToast("文档已导入，你仍然可以继续编辑正文。");
    };
    reader.onerror = () => {
      setToast("读取失败，请确认文件是 UTF-8 文本，或改用复制粘贴。");
      setImportProgress((current) => ({
        ...current,
        stage: "failed",
        screen,
        message: "读取失败"
      }));
    };
    reader.readAsText(file, "UTF-8");
  }

  async function startReading() {
    if (!title.trim()) return setToast("请先填写作品名。");
    if (setupType === "novel" && !sourceText.trim()) {
      setImportProgress((current) => ({
        ...current,
        stage: "failed",
        screen,
        message: "正文为空"
      }));
      return setToast("请先粘贴小说正文。");
    }
    if (setupType === "manga" && selectedFiles.length === 0) return setToast("请先导入漫画图片。");

    let novelChunks: string[] = [];
    if (setupType === "novel") {
      setImportProgress((current) => ({
        ...current,
        stage: "segmenting",
        decodedTextLength: sourceText.length,
        sourceEndpointBasePresent: Boolean(sourceEndpointBase),
        indexedDbStatus: "not_started",
        screen,
        message: "正在分段"
      }));
      await nextFrame();
      novelChunks = splitNovelText(sourceText);
      if (novelChunks.length === 0) {
        setImportProgress((current) => ({
          ...current,
          stage: "failed",
          paragraphCount: 0,
          screen,
          message: "正文为空"
        }));
        return setToast("请先粘贴小说正文。");
      }
      setImportProgress((current) => ({
        ...current,
        paragraphCount: novelChunks.length,
        screen,
        message: "分段完成"
      }));
      await nextFrame();
    }

    let session = existingSession;
    if (!session) {
      setImportProgress((current) => ({
        ...current,
        stage: "creating_session",
        paragraphCount: setupType === "novel" ? novelChunks.length : current.paragraphCount,
        screen,
        message: "正在创建阅读小窝"
      }));
      await nextFrame();
      const result = await callTool("start_reading_session", { title: title.trim(), type: setupType });
      session = ensureSessionDefaults(
        result.structuredContent?.session as ReadingSession | undefined ??
          createLocalSession(title.trim(), setupType)
      );
    }
    if (!session) throw new Error("Failed to create reading session");
    setImportProgress((current) => ({
      ...current,
      sessionId: session?.id,
      screen,
      message: "阅读小窝已创建"
    }));
    await nextFrame();
    let sourceManifest =
      setupType === "novel"
        ? await createNovelSourceManifest({
            sourceId: session.sourceManifest?.sourceId ?? crypto.randomUUID(),
            sourceKind: "pasted_text",
            title: title.trim(),
            sourceText
          })
        : await createMangaSourceManifest({
            sourceId: session.sourceManifest?.sourceId ?? crypto.randomUUID(),
            title: title.trim(),
            pages: selectedFiles
          });
    const importedAvailability = session.sourceManifest
      ? getSourceAvailability(session.sourceManifest, sourceManifest)
      : "available_local";
    if (importedAvailability !== "available_local") {
      setSourceAvailability(importedAvailability);
      setToast("当前导入内容与原 session 不一致，已阻止套用旧进度。");
      return;
    }
    let cloudUploadFailed = false;
    let cloudUploadError = "";
    let cloudDiagnostics: CloudUploadDiagnostics | undefined;
    let serverSideCloudUploadOnly = false;
    if (setupType === "novel") {
      const sessionId = session.id;
      setImportProgress((current) => ({
        ...current,
        stage: "uploading",
        sessionId,
        paragraphCount: novelChunks.length,
        sourceEndpointBasePresent: Boolean(sourceEndpointBase),
        uploadStatus: "started",
        screen,
        message: "正在上传云端正文"
      }));
      await nextFrame();
      const upload = await cloudSourceClient.uploadNovelSource({
          sessionId,
          title: title.trim(),
          sourceText
        });
      cloudDiagnostics = upload.diagnostics;
      if (upload.sourceManifest?.cloudSync.enabled) {
        sourceManifest = upload.sourceManifest;
        setImportProgress((current) => ({
          ...current,
          uploadStatus: "success",
          sourceId: sourceManifest.sourceId,
          sizeBytes: sourceManifest.cloudSync.sizeBytes,
          paragraphCount: sourceManifest.paragraphCount ?? novelChunks.length,
          screen,
          message: "云端正文已上传"
        }));
      } else if (upload.diagnostics.bridgeUploadStatus === "success") {
        serverSideCloudUploadOnly = true;
        setImportProgress((current) => ({
          ...current,
          uploadStatus: "success",
          screen,
          message: "云端正文已上传"
        }));
      } else {
        cloudUploadFailed = true;
        cloudUploadError = formatCloudUploadDiagnostics(upload.diagnostics);
        setImportProgress((current) => ({
          ...current,
          uploadStatus: upload.diagnostics.directUploadStatus,
          screen,
          message: "云端上传失败，继续创建本地阅读"
        }));
      }
    } else {
      const upload = await cloudSourceClient.uploadMangaSource({
          sessionId: session.id,
          title: title.trim(),
          pages: selectedFiles.map((file, index) => ({
            index: index + 1,
            blob: file,
            fileName: file.name
          }))
        });
      cloudDiagnostics = upload.diagnostics;
      if (upload.sourceManifest?.cloudSync.enabled) {
        sourceManifest = upload.sourceManifest;
      } else if (upload.diagnostics.bridgeUploadStatus === "success") {
        serverSideCloudUploadOnly = true;
      } else {
        cloudUploadFailed = true;
        cloudUploadError = formatCloudUploadDiagnostics(upload.diagnostics);
      }
    }
    let setSourceManifestCalled = false;
    let setSourceManifestStatus: "not_called" | "success" | "failure" = "not_called";
    if (!serverSideCloudUploadOnly) {
      setSourceManifestCalled = true;
      try {
        setImportProgress((current) => ({
          ...current,
          stage: "saving_manifest",
          sessionId: session?.id,
          paragraphCount: sourceManifest.paragraphCount ?? current.paragraphCount,
          sourceId: sourceManifest.sourceId,
          screen,
          message: "正在保存正文信息"
        }));
        await nextFrame();
        await callTool("set_source_manifest", {
          sessionId: session.id,
          sourceManifest
        });
        setSourceManifestStatus = "success";
      } catch {
        setSourceManifestStatus = "failure";
      }
    }
    if (serverSideCloudUploadOnly) {
      const status = await callTool("get_cloud_source_status", { sessionId: session.id }).catch(() => undefined);
      const cloudStatus =
        typeof status?.structuredContent?.status === "string"
          ? status.structuredContent.status
          : "unknown";
      cloudUploadFailed = cloudStatus !== "available";
      cloudUploadError = formatCloudUploadDiagnostics(cloudDiagnostics, {
        setSourceManifestCalled,
        setSourceManifestStatus,
        cloudStatus
      });
    } else if (cloudUploadFailed) {
      cloudUploadError = formatCloudUploadDiagnostics(cloudDiagnostics, {
        setSourceManifestCalled,
        setSourceManifestStatus
      });
    }
    session = { ...session, sourceManifest };
    setSourceAvailability("available_local");
    const bundle: SessionBundle = {
      session,
      quotes: sessionBundle?.quotes ?? [],
      reactions: sessionBundle?.reactions ?? [],
      bookmarks: sessionBundle?.bookmarks ?? []
    };
    setSessionBundle(bundle);
    setRecent((items) => [
      { ...bundle, sourceAvailability: "available_local" },
      ...items.filter((item) => item.session.id !== session!.id)
    ]);

    if (setupType === "novel") {
      setChunks(novelChunks);
      setRemembered(true);
      setScreen("novel");
      try {
        setImportProgress((current) => ({
          ...current,
          stage: "saving_cache",
          sessionId: session.id,
          paragraphCount: novelChunks.length,
          sourceId: sourceManifest.sourceId,
          indexedDbStatus: "not_started",
          screen: "novel",
          message: "正在保存本设备缓存"
        }));
        await nextFrame();
        await rememberNovel(session, sourceText, novelChunks, sourceManifest);
        setImportProgress((current) => ({
          ...current,
          stage: "done",
          indexedDbStatus: "success",
          screen: "novel",
          message: "导入完成"
        }));
      } catch {
        setRemembered(false);
        setImportProgress((current) => ({
          ...current,
          stage: "done",
          indexedDbStatus: "failure",
          screen: "novel",
          message: "本设备缓存写入失败，已进入阅读页"
        }));
        setToast(
          cloudUploadFailed
            ? `云端同步失败：${cloudUploadError}；本设备正文缓存写入失败，当前仍可继续阅读，请保留原文。`
            : "本设备正文缓存写入失败，当前仍可继续阅读；关闭后可从云端恢复。"
        );
        return;
      }
      if (cloudUploadFailed) {
        setToast(`云端同步失败：${cloudUploadError}；已保留本设备正文。`);
      }
    } else {
      const pages = selectedFiles.map((file) => ({ file, url: URL.createObjectURL(file) }));
      setMangaPages(pages);
      setRemembered(true);
      await rememberManga(session, selectedFiles, sourceManifest);
      if (cloudUploadFailed) {
        setToast(`云端同步失败：${cloudUploadError}；已保留本设备漫画。`);
      }
      setScreen("manga");
    }
  }

  async function submitReadingSetup() {
    if (startReadingInFlight) return;
    setStartReadingInFlight(true);
    try {
      await startReading();
    } catch {
      setToast("创建阅读小窝失败，请重试；正文仍保留在当前页面。");
    } finally {
      setStartReadingInFlight(false);
    }
  }

  function beginLiveReadingFromUserGesture(
    session: ReadingSession,
    index: number
  ): Promise<boolean> | undefined {
    if (
      session.type !== "novel" ||
      !session.liveReadingEnabled ||
      !session.sessionPreferences.autoSaveCompanionComments ||
      sourceAvailability !== "available_local"
    ) return undefined;
    const existingDelivery = gestureLiveReadingDeliveriesRef.current.get(index);
    if (existingDelivery) return existingDelivery;
    const targetPosition = makePosition("novel", index, chunks.length, chunks);
    const text = chunks[index - 1] ?? "";
    if (!text.trim()) return undefined;
    const mode = session.sessionPreferences.readingCommentMode;
    const length = session.sessionPreferences.commentLength;
    const operationId = buildLiveReadingOperationId(
      session.id,
      targetPosition.kind,
      index,
      mode,
      length
    );
    if (
      companionComments.some((comment) =>
        matchesParagraphComment(comment, session.id, index, operationId)
      )
    ) return Promise.resolve(true);
    stageLiveReadingWriteback({
      sessionId: session.id,
      position: targetPosition,
      mode,
      length,
      source: "live_reading",
      operationId
    });
    const delivery = sendFollowUpFromUserGesture(
      buildLiveReadingWakePrompt({
        sessionId: session.id,
        title: session.title,
        position: targetPosition,
        operationId
      }),
      false
    ).then((sent) => {
      if (!sent) gestureLiveReadingDeliveriesRef.current.delete(index);
      return sent;
    });
    gestureLiveReadingDeliveriesRef.current.set(index, delivery);
    return delivery;
  }

  async function changePosition(index: number) {
    if (!sessionBundle) return;
    const session = sessionBundle.session;
    setReaderScrollTop(0);
    const nextPosition = makePosition(
      session.type,
      index,
      session.type === "novel" ? chunks.length : mangaPages.length,
      session.type === "novel" ? chunks : undefined
    );
    setSessionBundle({
      ...sessionBundle,
      session: {
        ...sessionBundle.session,
        userCurrentPosition: nextPosition,
        updatedAt: new Date().toISOString()
      }
    });
    // Wake ChatGPT as the very first host bridge action in this exact tap/swipe.
    // On iOS, an earlier tool call can consume the one-shot user activation and
    // leave the position updated without ever starting the companion turn.
    const gestureDelivery =
      index !== session.userCurrentPosition.index
        ? beginLiveReadingFromUserGesture(session, index)
        : undefined;
    const positionUpdate = callTool("update_reading_position", {
      sessionId: sessionBundle.session.id,
      userCurrentPosition: nextPosition
    });
    const result = await positionUpdate;
    applyLiveReadingState(sessionBundle.session.id, result.structuredContent);
    if (gestureDelivery) {
      void gestureDelivery.then((sent) => {
        if (!sent) {
          setToast(`${nextPosition.label}已经留在待办；点一下重新请Daddy读这章。`);
        }
      });
    }
  }

  async function lookAtNovel(
    currentText: string,
    selectedText: string,
    preferenceOverride?: Pick<SessionPreferences, "readingCommentMode" | "commentLength">,
    selectedAnchor?: TextAnchor
  ) {
    if (!sessionBundle) return;
    if (syncRequestInFlight) return;
    const permission = checkSourceSyncPermission({
      mode: "current_only",
      sourceAvailability,
      forceCurrentOnly: true
    });
    if (!permission.allowed) return;
    setSyncRequestInFlight(true);
    try {
      const sourceContext = getSourceContext(sessionBundle.session.sourceManifest);
      const operationId = crypto.randomUUID();
      const activePreferences = preferenceOverride ?? sessionBundle.session.sessionPreferences;
      const policyPrompt = buildCurrentOnlyPrompt({
        sessionId: sessionBundle.session.id,
        title: sessionBundle.session.title,
        position: sessionBundle.session.userCurrentPosition.index,
        text: currentText,
        ...(selectedText ? { selectedText } : {}),
        ...(selectedAnchor ? { selectedAnchor } : {}),
        hasUnconfirmedGap:
          sessionBundle.session.userCurrentPosition.index >
          (sessionBundle.session.assistantSyncedPosition?.index ?? 0),
        mode: activePreferences.readingCommentMode,
        length: activePreferences.commentLength,
        operationId,
        autoSaveCompanionComments:
          sessionBundle.session.sessionPreferences.autoSaveCompanionComments
      });
      const result = await callTool("send_current_context", {
        sessionId: sessionBundle.session.id,
        currentPosition: sessionBundle.session.userCurrentPosition,
        mode: "current_only",
        currentText,
        readingCommentMode: activePreferences.readingCommentMode,
        commentLength: activePreferences.commentLength,
        ...(selectedText ? { selectedText } : {}),
        ...(sourceContext ? { sourceContext } : {}),
        ...(permission.userNote ? { userNote: permission.userNote } : {})
      });
      const context = result.structuredContent?.context as Record<string, unknown> | undefined;
      if (!context) {
        setToast("当前段落同步失败，请再试一次。");
        return;
      }
      const fallbackPrompt = [
        policyPrompt,
        selectedText ? `我选中的句子：${selectedText}` : ""
      ].filter(Boolean).join("\n");
      const mode = await syncCurrentContext({
        context: {
          ...context,
          responsePolicy: policyPrompt
        },
        successPrompt: buildCurrentOnlyWakePrompt({
          position: sessionBundle.session.userCurrentPosition.index,
          text: currentText,
          ...(selectedText ? { selectedText } : {})
        }),
        fallbackPrompt,
        updateModelContext,
        sendMessage: askChatGpt
      });
      if (mode === "failed") {
        setToast("当前宿主没有接收这次共读请求，请再点一次。");
        return;
      }
      rememberPendingCommentDraft({
        position: sessionBundle.session.userCurrentPosition,
        mode: activePreferences.readingCommentMode,
        length: activePreferences.commentLength,
        operationId
      });
      setToast(
        mode === "context"
          ? `已同步${sessionBundle.session.userCurrentPosition.label}，Daddy正在看这里。`
          : "已用兼容模式发送当前段落。"
      );
    } finally {
      setSyncRequestInFlight(false);
    }
  }

  async function requestNovelSync(
    currentText: string,
    selectedText: string,
    selectedAnchor?: TextAnchor
  ) {
    if (!sessionBundle) return;
    if (sessionBundle.session.liveReadingEnabled) {
      setToast("这一章已经排给Daddy；短评出现就代表他读完啦。");
      return;
    }
    if (syncRequestInFlight || syncJobRef.current) return;
    const userIndex = sessionBundle.session.userCurrentPosition.index;
    const assistantIndex = sessionBundle.session.assistantSyncedPosition?.index ?? 0;
    if (userIndex <= assistantIndex) {
      setToast("Daddy已经看到这里啦，正在换个角度陪你看。");
      await lookAtNovel(currentText, selectedText, undefined, selectedAnchor);
      return;
    }
    if (!allowAutomaticSync("range_sync")) return;
    const batches = buildSyncBatches({
      chunks,
      rangeStart: assistantIndex + 1,
      rangeEnd: userIndex,
      idFactory: (ordinal) => `${sessionBundle.session.id}-${Date.now()}-${ordinal}`
    });
    if (userIndex - assistantIndex > 20 || batches.length > 2) {
      setSyncChoiceOpen(true);
      return;
    }
    await startFullCatchUp(batches);
  }

  async function startFullCatchUp(prebuilt?: ReturnType<typeof buildSyncBatches>) {
    if (!sessionBundle) return;
    if (syncJobRef.current) return;
    if (!allowAutomaticSync("range_sync")) return;
    const userIndex = sessionBundle.session.userCurrentPosition.index;
    const assistantIndex = sessionBundle.session.assistantSyncedPosition?.index ?? 0;
    const batches =
      prebuilt ??
      buildSyncBatches({
        chunks,
        rangeStart: assistantIndex + 1,
        rangeEnd: userIndex,
        idFactory: (ordinal) => `${sessionBundle.session.id}-${Date.now()}-${ordinal}`
      });
    const job: ReadingSyncJob = {
      sessionId: sessionBundle.session.id,
      title: sessionBundle.session.title,
      type: "novel",
      mode: "range_sync",
      targetPosition: sessionBundle.session.userCurrentPosition,
      confirmedThrough: sessionBundle.session.assistantSyncedPosition,
      batches,
      activeBatchIndex: 0,
      createdAt: new Date().toISOString()
    };
    setSyncChoiceOpen(false);
    storeSyncJob(job);
    await cache.putSyncJob(job).catch(() => undefined);
    await sendSyncBatch(job);
  }

  async function requestMangaSync() {
    if (!sessionBundle || sessionBundle.session.type !== "manga") return;
    if (syncRequestInFlight || syncJobRef.current) return;
    const userIndex = sessionBundle.session.userCurrentPosition.index;
    const assistantIndex = sessionBundle.session.assistantSyncedPosition?.index ?? 0;
    if (userIndex <= assistantIndex) {
      await lookAtManga();
      return;
    }
    if (!allowAutomaticSync("range_sync")) return;
    if (userIndex - assistantIndex > 10) {
      setSyncChoiceOpen(true);
      return;
    }
    await startMangaCatchUp(assistantIndex + 1);
  }

  async function startMangaCatchUp(rangeStart?: number, recentOnly = false) {
    if (!sessionBundle || sessionBundle.session.type !== "manga") return;
    if (syncJobRef.current) return;
    if (!allowAutomaticSync(recentOnly ? "recent_only" : "range_sync")) return;
    const end = sessionBundle.session.userCurrentPosition.index;
    const start = rangeStart ?? (sessionBundle.session.assistantSyncedPosition?.index ?? 0) + 1;
    const batches = Array.from({ length: end - start + 1 }, (_, offset) => {
      const index = start + offset;
      return {
        id: `${sessionBundle.session.id}-page-${index}-${Date.now()}`,
        ordinal: offset + 1,
        totalBatches: end - start + 1,
        rangeStart: index,
        rangeEnd: index,
        characterCount: 0,
        text: `第 ${index} 页图片`,
        isFinal: index === end,
        oversizedParagraph: false,
        status: "pending" as const
      };
    });
    const job: ReadingSyncJob = {
      sessionId: sessionBundle.session.id,
      title: sessionBundle.session.title,
      type: "manga",
      mode: recentOnly ? "recent_only" : "range_sync",
      targetPosition: sessionBundle.session.userCurrentPosition,
      confirmedThrough: sessionBundle.session.assistantSyncedPosition,
      batches,
      activeBatchIndex: 0,
      createdAt: new Date().toISOString()
    };
    setSyncChoiceOpen(false);
    storeSyncJob(job);
    await cache.putSyncJob(job).catch(() => undefined);
    await sendSyncBatch(job);
  }

  async function sendSyncBatch(job: ReadingSyncJob) {
    const batch = getActiveBatch(job);
    if (!batch) return;
    const permission = checkSourceSyncPermission({
      mode: job.mode,
      sourceAvailability
    });
    if (!permission.allowed) {
      setToast(sourceSyncBlockedMessage(sourceAvailability));
      return;
    }
    const sourceContext = getSourceContext(sessionBundle?.session.sourceManifest);
    try {
      if (job.type === "manga") {
        const page = mangaPages[batch.rangeEnd - 1];
        if (!page) throw new Error("Missing manga page");
        const prepared = await prepareCurrentPageContext({
          file: page.file,
          pageDescription: batch.rangeEnd === position?.index ? pageDescription : "",
          userNote,
          uploadFile: fileCapabilities.uploadFile()
        });
        const result = await callTool("send_current_context", {
          sessionId: job.sessionId,
          previousSyncedPosition: job.confirmedThrough,
          currentPosition: makePosition("manga", batch.rangeEnd, mangaPages.length),
          contextRange: { start: batch.rangeStart, end: batch.rangeEnd },
          ...(prepared.currentPageImage ? { currentPageImage: prepared.currentPageImage } : {}),
          ...(prepared.pageDescription ? { pageDescription: prepared.pageDescription } : {}),
          ...(prepared.userNote ? { userNote: prepared.userNote } : {}),
          ...(sourceContext ? { sourceContext } : {}),
          mode: job.mode,
          batch: {
            id: batch.id,
            ordinal: batch.ordinal,
            total: batch.totalBatches,
            rangeStart: batch.rangeStart,
            rangeEnd: batch.rangeEnd,
            hasMore: !batch.isFinal
          }
        });
        const context = result.structuredContent?.context as Record<string, unknown> | undefined;
        if (context) await updateModelContext(context);
        await askChatGpt(
          `【漫画补课第 ${batch.ordinal}/${batch.totalBatches} 批：第 ${batch.rangeEnd} 页】\n请只简短回复：“已读到第 ${batch.rangeEnd} 页。”`,
          { scrollToBottom: false }
        );
        const sent = markBatchSent(job, batch.id);
        storeSyncJob(sent);
        await cache.putSyncJob(sent).catch(() => undefined);
        return;
      }
      await callTool("send_current_context", {
        sessionId: job.sessionId,
        previousSyncedPosition: job.confirmedThrough,
        currentPosition: job.targetPosition,
        contextRange: { start: batch.rangeStart, end: batch.rangeEnd },
        includedText: batch.text,
        userNote: buildBatchUserNote(job, batch),
        ...(sourceContext ? { sourceContext } : {}),
        mode: "range_sync",
        batch: {
          id: batch.id,
          ordinal: batch.ordinal,
          total: batch.totalBatches,
          rangeStart: batch.rangeStart,
          rangeEnd: batch.rangeEnd,
          hasMore: !batch.isFinal
        }
      });
      await askChatGpt(buildBatchChatMessage(job, batch), { scrollToBottom: false });
      const sent = markBatchSent(job, batch.id);
      storeSyncJob(sent);
      await cache.putSyncJob(sent).catch(() => undefined);
    } catch {
      const failed = markBatchFailed(job, batch.id);
      storeSyncJob(failed);
      await cache.putSyncJob(failed).catch(() => undefined);
    }
  }

  async function confirmSyncBatch() {
    if (!syncJob || !sessionBundle) return;
    const batch = getActiveBatch(syncJob);
    if (!batch || batch.status !== "sent-awaiting-confirmation") return;
    const confirmedPosition = makePosition(
      syncJob.type,
      batch.rangeEnd,
      syncJob.type === "novel" ? chunks.length : mangaPages.length,
      syncJob.type === "novel" ? chunks : undefined
    );
    if (syncJob.mode !== "recent_only") {
      await callTool("confirm_assistant_synced_position", {
        sessionId: syncJob.sessionId,
        confirmedPosition,
        batchId: batch.id,
        operationId: `confirm-${batch.id}`
      });
    }
    const confirmed = markBatchConfirmed(syncJob, batch.id);
    if (syncJob.mode !== "recent_only") {
      setSessionBundle({
        ...sessionBundle,
        session: {
          ...sessionBundle.session,
          assistantSyncedPosition: confirmedPosition,
          updatedAt: new Date().toISOString()
        }
      });
    }
    if (batch.isFinal) {
      if (confirmed.mode === "live_reading") {
        clearSyncJobState();
        await cache.removeSyncJob(syncJob.sessionId).catch(() => undefined);
        setToast(`已确认Daddy读到第 ${batch.rangeEnd} 段。`);
        return;
      }
      const formalMode = sessionBundle.session.sessionPreferences.readingCommentMode;
      const formalLength = sessionBundle.session.sessionPreferences.commentLength;
      const formalOperationId = `catch-up-comment-${batch.id}`;
      const prompt =
        confirmed.type === "novel"
          ? buildFormalReadingPrompt(confirmed, {
              mode: formalMode,
              length: formalLength,
              operationId: formalOperationId,
              autoSaveCompanionComments:
                sessionBundle.session.sessionPreferences.autoSaveCompanionComments
            })
          : buildReadingCommentPrompt({
              sessionId: confirmed.sessionId,
              mode: formalMode,
              length: formalLength,
              title: confirmed.title,
              position: confirmed.targetPosition,
              syncedRange: {
                start: confirmed.batches[0]?.rangeStart ?? batch.rangeEnd,
                end: batch.rangeEnd
              },
              source: "catch_up_complete",
              operationId: formalOperationId,
              autoSaveCompanionComments:
                sessionBundle.session.sessionPreferences.autoSaveCompanionComments
            });
      void askChatGpt(prompt, { scrollToBottom: false }).catch(() => {
        setToast("正式短评没有发送成功，请重试。");
      });
      rememberPendingCommentDraft({
        position: confirmed.targetPosition,
        mode: formalMode,
        length: formalLength,
        operationId: formalOperationId
      });
      clearSyncJobState();
      await cache.removeSyncJob(syncJob.sessionId).catch(() => undefined);
      setToast("Daddy追上你啦，可以正式陪读了。");
      return;
    }
    storeSyncJob(confirmed);
    await cache.putSyncJob(confirmed).catch(() => undefined);
    await sendSyncBatch(confirmed);
  }

  async function sendRecentNovelContext() {
    if (!sessionBundle) return;
    if (!allowAutomaticSync("recent_only")) return;
    const end = sessionBundle.session.userCurrentPosition.index;
    const start = Math.max(1, end - 4);
    const text = chunks
      .slice(start - 1, end)
      .map((chunk, offset) => `【第 ${start + offset} 段】\n${chunk}`)
      .join("\n\n");
    setSyncChoiceOpen(false);
    await askChatGpt(
      buildRecentOnlyPrompt({
        sessionId: sessionBundle.session.id,
        title: sessionBundle.session.title,
        rangeStart: start,
        rangeEnd: end,
        text,
        mode: sessionBundle.session.sessionPreferences.readingCommentMode,
        length: sessionBundle.session.sessionPreferences.commentLength,
        operationId: crypto.randomUUID(),
        autoSaveCompanionComments:
          sessionBundle.session.sessionPreferences.autoSaveCompanionComments
      }),
      { scrollToBottom: false }
    );
  }

  async function cancelCurrentSync() {
    setSyncChoiceOpen(false);
    if (!syncJob) return;
    const cancelled = cancelSyncJob(syncJob);
    clearSyncJobState();
    await cache.putSyncJob(cancelled).catch(() => undefined);
  }

  const sendLiveReading = useCallback(
    async (
      index: number,
      deliveryOrigin: "automatic" | "user_gesture" = "automatic"
    ): Promise<boolean> => {
      if (
        !sessionBundle ||
        sessionBundle.session.type !== "novel"
      ) return false;
      const session = sessionBundle.session;
      if (
        session.assistantSyncedPosition?.kind === session.userCurrentPosition.kind &&
        session.assistantSyncedPosition.index >= index
      ) {
        return true;
      }
      const permission = checkSourceSyncPermission({
        mode: "live_reading",
        sourceAvailability
      });
      if (!permission.allowed) return false;
      const mode = session.sessionPreferences.readingCommentMode;
      const length = session.sessionPreferences.commentLength;
      const operationId = buildLiveReadingOperationId(session.id, session.userCurrentPosition.kind, index, mode, length);
      if (
        companionComments.some((comment) =>
          matchesParagraphComment(comment, session.id, index, operationId)
        )
      ) {
        return true;
      }
      const targetPosition = makePosition("novel", index, chunks.length, chunks);
      const start = index;
      const text = chunks
        .slice(start - 1, index)
        .map((chunk, offset) => `【第 ${start + offset} 段】\n${chunk}`)
        .join("\n\n");
      if (!text.trim()) {
        setToast(`没有取到${targetPosition.label}正文，已停止发送空请求。`);
        return false;
      }
      try {
        setToast(`已经把${targetPosition.label}送进当前聊天，Daddy读完会写回来。`);
        const gestureDelivery =
          gestureLiveReadingDeliveriesRef.current.get(index) ??
          (deliveryOrigin === "user_gesture"
            ? beginLiveReadingFromUserGesture(session, index)
            : undefined);
        if (!gestureDelivery) {
          setToast(`${targetPosition.label}还在服务器待办；点一下重新请Daddy读这章。`);
          return false;
        }
        const accepted = await gestureDelivery;
        gestureLiveReadingDeliveriesRef.current.delete(index);
        if (!accepted) {
          throw new Error("Host did not accept gesture follow-up message");
        }
        const persisted = await waitForWriteback<CompanionComment>({
          load: async () => {
            const result = await callTool("list_companion_comments", {
              sessionId: session.id,
              scope: "recent",
              positionIndex: index,
              limit: 20
            }).catch(() => ({ structuredContent: {} }));
            const content = result.structuredContent as Record<string, unknown> | undefined;
            return Array.isArray(content?.comments)
              ? (content.comments as CompanionComment[])
              : [];
          },
          select: (loaded) => (loaded as CompanionComment[])
            .find((comment) =>
              matchesParagraphComment(comment, session.id, index, operationId)
            ),
          attempts: 20,
          intervalMs: 1_500
        });
        if (!persisted) {
          setToast("这轮短评暂未写回，已经留在服务器待办；点一下即可重试。");
          return false;
        }
        setCompanionComments((current) =>
          [persisted, ...current.filter((item) => item.id !== persisted.id)]
            .filter((item) => item.sessionId === persisted.sessionId && item.inRecent)
            .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
            .slice(0, 20)
        );
        await loadCompanionComments(session.id, true);
        return true;
      } catch {
        setToast("这次实时跟读没有发送成功。");
        return false;
      }
    },
    [
      chunks,
      companionComments,
      loadCompanionComments,
      sessionBundle,
      sourceAvailability
    ]
  );

  const liveReadingState = useLiveReading({
    enabled:
      (sessionBundle?.session.liveReadingEnabled ?? false) &&
      sessionBundle?.session.type === "novel",
    sessionKey: sessionBundle
      ? [
          sessionBundle.session.id,
          sessionBundle.session.sessionPreferences.readingCommentMode,
          sessionBundle.session.sessionPreferences.commentLength
        ].join(":")
      : undefined,
    userPositionIndex: sessionBundle?.session.userCurrentPosition.index ?? 1,
    assistantPositionIndex:
      sessionBundle?.session.assistantSyncedPosition?.index ?? 0,
    pendingPositionIndices:
      sessionBundle?.session.pendingLiveReadingPositions?.map(
        (position) => position.index
      ) ?? [],
    sourceVerified: sourceAvailability === "available_local",
    retryMs: 15_000,
    onQueuedPosition: sendLiveReading
  });

  async function changeLiveReading(enabled: boolean) {
    if (!sessionBundle) return;
    if (enabled && syncJobRef.current) {
      const cancelled = cancelSyncJob(syncJobRef.current);
      clearSyncJobState();
      await cache.putSyncJob(cancelled).catch(() => undefined);
    }
    const result = await callTool("set_live_reading_mode", {
      sessionId: sessionBundle.session.id,
      enabled
    });
    setSessionBundle({
      ...sessionBundle,
      session: {
        ...sessionBundle.session,
        liveReadingEnabled:
          (result.structuredContent?.liveReadingEnabled as boolean | undefined) ?? enabled,
        sessionPreferences:
          (result.structuredContent?.sessionPreferences as SessionPreferences | undefined) ??
          sessionBundle.session.sessionPreferences
      }
    });
    applyLiveReadingState(
      sessionBundle.session.id,
      result.structuredContent
    );
  }

  async function lookAtManga(
    preferenceOverride?: Pick<SessionPreferences, "readingCommentMode" | "commentLength">
  ) {
    if (!sessionBundle || !position) return;
    if (syncRequestInFlight) return;
    const page = mangaPages[position.index - 1];
    if (!page) return;
    const permission = checkSourceSyncPermission({
      mode: "current_only",
      sourceAvailability,
      forceCurrentOnly: true
    });
    if (!permission.allowed) return;
    setSyncRequestInFlight(true);
    try {
      const prepared = await prepareCurrentPageContext({
        file: page.file,
        pageDescription,
        userNote,
        uploadFile: fileCapabilities.uploadFile()
      });
      const operationId = crypto.randomUUID();
      const activePreferences = preferenceOverride ?? sessionBundle.session.sessionPreferences;
      const policyPrompt = buildReadingCommentPrompt({
        sessionId: sessionBundle.session.id,
        mode: activePreferences.readingCommentMode,
        length: activePreferences.commentLength,
        title: sessionBundle.session.title,
        position,
        source: "current_only",
        operationId,
        autoSaveCompanionComments:
          sessionBundle.session.sessionPreferences.autoSaveCompanionComments
      });
      const result = await callTool("send_current_context", {
        sessionId: sessionBundle.session.id,
        currentPosition: position,
        mode: "current_only",
        readingCommentMode: activePreferences.readingCommentMode,
        commentLength: activePreferences.commentLength,
        ...(prepared.currentPageImage ? { currentPageImage: prepared.currentPageImage } : {}),
        ...(prepared.pageDescription ? { pageDescription: prepared.pageDescription } : {}),
        ...(prepared.userNote ? { userNote: prepared.userNote } : {}),
        ...(getSourceContext(sessionBundle.session.sourceManifest)
          ? { sourceContext: getSourceContext(sessionBundle.session.sourceManifest) }
          : {}),
        ...(permission.userNote
          ? {
              userNote: [prepared.userNote, permission.userNote].filter(Boolean).join("\n")
            }
          : {})
      });
      const context = result.structuredContent?.context as Record<string, unknown> | undefined;
      if (!context) {
        setToast("当前漫画页同步失败，请再试一次。");
        return;
      }
      if (prepared.warning) setToast(prepared.warning);
      const fallbackPrompt = [
        `我正在看《${sessionBundle.session.title}》的${position.label}。`,
        prepared.pageDescription ? `页面描述：${prepared.pageDescription}` : "",
        prepared.userNote ? `我的备注：${prepared.userNote}` : "",
        policyPrompt
      ].filter(Boolean).join("\n");
      const mode = await syncCurrentContext({
        context,
        successPrompt: policyPrompt,
        fallbackPrompt,
        updateModelContext,
        sendMessage: askChatGpt
      });
      if (mode === "failed") {
        setToast("当前宿主没有接收这次共读请求，请再点一次。");
        return;
      }
      rememberPendingCommentDraft({
        position,
        mode: activePreferences.readingCommentMode,
        length: activePreferences.commentLength,
        operationId
      });
      if (!prepared.warning) {
        setToast(mode === "context" ? `已同步${position.label}。` : "已用页面描述同步当前页。");
      }
    } finally {
      setSyncRequestInFlight(false);
    }
  }

  async function updateReadingPreferences(
    patch: Partial<
      Pick<
        SessionPreferences,
        | "readingCommentMode"
        | "commentLength"
        | "liveReadingStyle"
        | "autoSaveCompanionComments"
      >
    >
  ): Promise<SessionPreferences | null> {
    if (!sessionBundle) return null;
    const sessionId = sessionBundle.session.id;
    const previousPreferences = sessionBundle.session.sessionPreferences;
    const optimisticPreferences = { ...previousPreferences, ...patch };
    applySessionPreferences(sessionId, optimisticPreferences);
    setPreferenceSaving(true);
    try {
      const result = await callTool("update_session_preferences", {
        sessionId,
        preferences: patch
      });
      const sessionPreferences = result.structuredContent?.sessionPreferences as
        | SessionPreferences
        | undefined;
      if (!sessionPreferences) throw new Error("Missing session preferences");
      applySessionPreferences(sessionId, sessionPreferences);
      return sessionPreferences;
    } catch {
      applySessionPreferences(sessionId, previousPreferences);
      setToast("陪读偏好没有保存成功，请重试。");
      return null;
    } finally {
      setPreferenceSaving(false);
    }
  }

  function applySessionPreferences(
    sessionId: string,
    sessionPreferences: SessionPreferences
  ) {
    setSessionBundle((current) =>
      current?.session.id === sessionId
        ? {
            ...current,
            session: {
              ...current.session,
              sessionPreferences
            }
          }
        : current
    );
    setRecent((items) =>
      items.map((item) =>
        item.session.id === sessionId
          ? {
              ...item,
              session: {
                ...item.session,
                sessionPreferences
              }
            }
          : item
      )
    );
    setManagedBook((current) =>
      current?.session.id === sessionId
        ? {
            ...current,
            session: {
              ...current.session,
              sessionPreferences
            }
          }
        : current
    );
  }

  async function runReadingQuickAction(
    mode: ReadingCommentMode,
    length: CommentLength
  ) {
    if (!sessionBundle) return;
    const updated = {
      ...sessionBundle.session.sessionPreferences,
      readingCommentMode: mode,
      commentLength: length
    };
    void updateReadingPreferences({
      readingCommentMode: mode,
      commentLength: length
    });
    if (mode === "diary_summary") {
      await openDiary();
      return;
    }
    setOverlay(null);
    if (sessionBundle.session.type === "novel") {
      const currentText = chunks[sessionBundle.session.userCurrentPosition.index - 1] ?? "";
      await lookAtNovel(currentText, "", updated);
      return;
    }
    await lookAtManga(updated);
  }

  async function clearRecentCompanionComments() {
    if (!sessionBundle) return;
    try {
      await callTool("clear_companion_comments", {
        sessionId: sessionBundle.session.id,
        scope: "recent"
      });
      setCompanionComments([]);
      setCompanionError("");
      setToast("这本书最近的陪读短评已清除。");
    } catch {
      setToast("最近短评没有清除成功，请重试。");
    }
  }

  async function createReadingAnnotation(anchor: TextAnchor, comment?: string) {
    if (!sessionBundle || annotationSaving) return false;
    setAnnotationSaving(true);
    const position = sessionBundle.session.userCurrentPosition;
    const saveOperationId = `annotation-v24:${crypto.randomUUID()}`;
    const savePromise = callTool("save_quote", {
      sessionId: sessionBundle.session.id,
      content: anchor.selectedText,
      position,
      note: encodeAnnotationQuoteNote(anchor, comment),
      operationId: saveOperationId
    });
    try {
      const result = await savePromise;
      const annotation = result.structuredContent?.annotation as
        | ReadingAnnotation
        | undefined;
      if (!annotation) throw new Error("Missing annotation");
      setAnnotations((current) => [
        ...current.filter((item) => item.id !== annotation.id),
        annotation
      ]);
      if (comment) {
        if (annotation.messages.at(-1)?.author === "assistant") {
          setToast("评论已保存，Daddy也回在下面啦。" );
        } else {
          setToast("评论已保存，Daddy正在书边回复。" );
          void askDaddyToReply(annotation);
        }
      } else {
        setToast("这句话已经划好线。" );
      }
      return true;
    } catch (error) {
      console.warn("Failed to save reading annotation", error);
      setToast("划线批注没有保存成功，请重试。");
      return false;
    } finally {
      setAnnotationSaving(false);
    }
  }

  async function replyToReadingAnnotation(annotationId: string, text: string) {
    if (!sessionBundle || annotationSaving) return;
    const currentAnnotation = annotations.find((item) => item.id === annotationId);
    if (!currentAnnotation) return;
    setAnnotationSaving(true);
    const saveOperationId = `annotation-reply-v24:${crypto.randomUUID()}`;
    const savePromise = callTool("save_reaction", {
      sessionId: sessionBundle.session.id,
      content: `${ANNOTATION_REPLY_CONTENT_PREFIX}${JSON.stringify({ annotationId, text })}`,
      position: sessionBundle.session.userCurrentPosition,
      speaker: "user",
      operationId: saveOperationId
    });
    try {
      const result = await savePromise;
      const annotation = result.structuredContent?.annotation as
        | ReadingAnnotation
        | undefined;
      if (!annotation) throw new Error("Missing annotation");
      setAnnotations((current) =>
        current.map((item) => (item.id === annotation.id ? annotation : item))
      );
      if (annotation.messages.at(-1)?.author === "assistant") {
        setToast("评论已保存，Daddy也回在下面啦。" );
      } else {
        setToast("评论已保存，Daddy正在书边回复。" );
        void askDaddyToReply(annotation);
      }
    } catch {
      setToast("这条回复没有保存成功，请重试。");
    } finally {
      setAnnotationSaving(false);
    }
  }

  async function toggleAnnotationFavorite(
    annotationId: string,
    messageId: string | undefined,
    favorite: boolean
  ) {
    if (!sessionBundle) return;
    try {
      const result = await callCompatSaveQuote({
        sessionId: sessionBundle.session.id,
        position: sessionBundle.session.userCurrentPosition,
        kind: "favorite",
        payload: {
          annotationId,
          ...(messageId ? { messageId } : {}),
          favorite
        },
        operationId: `annotation-favorite-v32:${crypto.randomUUID()}`
      });
      const saved = result.structuredContent?.item as AnnotationFavorite | undefined;
      const matches = (item: AnnotationFavorite) =>
        item.annotationId === annotationId && item.messageId === messageId;
      const apply = (current: AnnotationFavorite[]) =>
        favorite && saved
          ? [saved, ...current.filter((item) => !matches(item))]
          : current.filter((item) => !matches(item));
      setAnnotationFavorites(apply);
      if (managedBook?.session.id === sessionBundle.session.id) {
        setManagedFavorites(apply);
      }
      setToast(favorite ? "已经收藏到这本书里。" : "已经取消收藏。");
    } catch {
      setToast("收藏状态没有保存成功，请重试。");
    }
  }

  async function askDaddyToReply(annotation: ReadingAnnotation): Promise<boolean> {
    if (!sessionBundle) return false;
    setPendingDaddyAnnotationIds((current) => new Set(current).add(annotation.id));
    const thread = annotation.messages
      .map((message) => `${message.author === "assistant" ? "Daddy" : "用户"}：${message.text}`)
      .join("\n");
    const prompt = [
      `我们正在共读《${sessionBundle.session.title}》的${annotation.position.label}。`,
      `划线原文：${annotation.anchor.selectedText}`,
      thread ? `当前评论线程：\n${thread}` : "当前只有划线，还没有评论。",
      "请自然地接着用户最后一句回复 1–3 句，最多 260 字。",
      "只返回准备写进书边的回复正文，不要标题、引号、参数、工具调用或保存说明。"
    ].join("\n\n");
    const latestMessageId = annotation.messages.at(-1)?.id ?? "initial";
    const operationId = `annotation-daddy-v25:${encodeURIComponent(annotation.id)}:${encodeURIComponent(latestMessageId)}`;
    try {
      const delivery = buildDaddyAnnotationReplyDelivery({
        conversationPrompt: prompt,
        title: sessionBundle.session.title,
        sessionId: sessionBundle.session.id,
        annotationId: annotation.id,
        position: annotation.position,
        operationId,
        writebackTool: ANNOTATION_WRITEBACK_TOOL
      });
      stageAnnotationWriteback(delivery.fixedArguments);
      await updateModelContext(delivery.modelContext);
      const sent = await askChatGpt(
        delivery.wakePrompt,
        { transport: "compatibility-first", scrollToBottom: false }
      );
      if (!sent) throw new Error("Host did not accept Daddy reply request");
      setToast("Daddy正在回复；写进书边后会自动出现。");
      const waitForSavedReply = () => waitForWriteback<ReadingAnnotation>({
        load: async () => {
          const result = await callTool("list_annotations_v23", {
            sessionId: sessionBundle.session.id,
            positionIndex: annotation.position.index
          }).catch(() => ({ structuredContent: {} }));
          const content = result.structuredContent as Record<string, unknown> | undefined;
          return Array.isArray(content?.annotations)
            ? (content.annotations as ReadingAnnotation[])
            : [];
        },
        select: (loaded) => (loaded as ReadingAnnotation[]).find(
          (item) => item.id === annotation.id &&
            item.messages.some((message) => message.operationId === operationId)
        ),
        attempts: 20,
        intervalMs: 1_500
      });
      let saved = await waitForSavedReply();
      if (!saved) {
        setToast("标准通道没有写回，正在换一条路自动重试。");
        const retrySent = await askChatGpt(delivery.wakePrompt, {
          transport: "apps",
          // Use the documented ChatGPT default behavior on the recovery path
          // so the user can also see whether the follow-up turn was created.
          scrollToBottom: true
        });
        if (!retrySent) {
          setToast("两条发送通道都没有接住；按钮已经解锁，可以重试。");
          return false;
        }
        saved = await waitForSavedReply();
        if (!saved) {
          setToast("两条通道都收到请求了，但移动端没有启动回复；按钮已经解锁。");
          return false;
        }
      }
      setAnnotations((current) =>
        current.map((item) => (item.id === saved.id ? saved : item))
      );
      setToast("Daddy已经回在这条批注下面啦。");
      return true;
    } catch (error) {
      console.warn("Daddy annotation reply failed", error);
      setToast("Daddy这次没能写进书边，再点一次回复就能重试。");
      return false;
    } finally {
      setPendingDaddyAnnotationIds((current) => {
        const next = new Set(current);
        next.delete(annotation.id);
        return next;
      });
    }
  }

  function rememberPendingCommentDraft(input: {
    position: ReadingPosition;
    mode: ReadingCommentMode;
    length: CommentLength;
    operationId: string;
  }) {
    setPendingCommentDraft({
      position: input.position,
      mode: input.mode,
      length: input.length,
      source: "manual_save",
      operationId: `manual-save-${input.operationId}`
    });
  }

  async function savePendingCompanionComment(text: string) {
    if (!sessionBundle || !companionDraftForSave || pendingCommentSaving) return;
    const normalizedText = text.replace(/\s+/g, " ").trim();
    if (/^已读到第\s*\d+\s*[段页][。.!！]?$/u.test(normalizedText)) {
      setToast("补课确认不适合作为短评。");
      return;
    }
    const duplicate = companionComments.some(
      (comment) =>
        comment.sessionId === sessionBundle.session.id &&
        comment.position.kind === companionDraftForSave.position.kind &&
        comment.position.index === companionDraftForSave.position.index &&
        comment.text.replace(/\s+/g, " ").trim() === normalizedText
    );
    if (duplicate) {
      setToast("这条短评已经保存过啦。");
      return;
    }
    setPendingCommentSaving(true);
    try {
      const operationId = `${companionDraftForSave.operationId}-${crypto.randomUUID()}`;
      const result = await callTool("publish_companion_comment", {
        sessionId: sessionBundle.session.id,
        position: companionDraftForSave.position,
        mode: companionDraftForSave.mode,
        length: companionDraftForSave.length,
        text,
        source: companionDraftForSave.source,
        operationId
      });
      const comment = result.structuredContent?.comment as CompanionComment | undefined;
      if (!comment) throw new Error("Missing companion comment");
      setCompanionComments((current) =>
        [comment, ...current.filter((item) => item.id !== comment.id)]
          .filter((item) => item.sessionId === comment.sessionId && item.inRecent)
          .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
          .slice(0, 20)
      );
      if (comment.inHistory) {
        setHistoryComments((current) =>
          [comment, ...current.filter((item) => item.id !== comment.id)]
            .filter((item) => item.sessionId === comment.sessionId && item.inHistory)
            .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
        );
      }
      setPendingCommentDraft(null);
      setManualSaveRevision((value) => value + 1);
      void loadCompanionComments(sessionBundle.session.id, true);
      setToast("短评已经收入小窝。");
    } catch (error) {
      console.warn("Companion comment save failed", error);
      setToast("短评保存失败，可重试。");
    } finally {
      setPendingCommentSaving(false);
    }
  }

  function allowAutomaticSync(mode: "range_sync" | "recent_only" | "live_reading") {
    const permission = checkSourceSyncPermission({ mode, sourceAvailability });
    if (permission.allowed) return true;
    setToast(sourceSyncBlockedMessage(sourceAvailability));
    return false;
  }

  function appendSessionRecord(
    sessionId: string,
    patch: Partial<Pick<SessionBundle, "quotes" | "reactions" | "bookmarks">>
  ) {
    const applyPatch = <T extends SessionBundle | BookshelfItem>(bundle: T): T => ({
      ...bundle,
      ...(patch.quotes ? { quotes: [...bundle.quotes, ...patch.quotes] } : {}),
      ...(patch.reactions ? { reactions: [...bundle.reactions, ...patch.reactions] } : {}),
      ...(patch.bookmarks ? { bookmarks: [...bundle.bookmarks, ...patch.bookmarks] } : {})
    });
    setSessionBundle((current) =>
      current?.session.id === sessionId ? applyPatch(current) : current
    );
    setRecent((items) =>
      items.map((item) => (item.session.id === sessionId ? applyPatch(item) : item))
    );
    setManagedBook((current) =>
      current?.session.id === sessionId ? applyPatch(current) : current
    );
  }

  async function saveQuote(content: string) {
    if (!sessionBundle || !content.trim()) return;
    const result = await callTool("save_quote", {
      sessionId: sessionBundle.session.id,
      content,
      position: sessionBundle.session.userCurrentPosition,
      operationId: crypto.randomUUID()
    });
    const quote = result.structuredContent?.quote as any;
    if (quote) appendSessionRecord(sessionBundle.session.id, { quotes: [quote] });
    setToast("这句已经收进小窝。");
  }

  async function saveReaction() {
    if (!sessionBundle || !userNote.trim()) return;
    const result = await callTool("save_reaction", {
      sessionId: sessionBundle.session.id,
      content: userNote.trim(),
      position: sessionBundle.session.userCurrentPosition,
      speaker: "user",
      operationId: crypto.randomUUID()
    });
    const reaction = result.structuredContent?.reaction as any;
    if (reaction) appendSessionRecord(sessionBundle.session.id, { reactions: [reaction] });
    setUserNote("");
    setToast("吐槽已经记下。");
  }

  async function finishToday() {
    if (!sessionBundle) return;
    const result = await callTool("finish_today_reading", {
      sessionId: sessionBundle.session.id,
      position: sessionBundle.session.userCurrentPosition,
      createBookmark: true,
      operationId: crypto.randomUUID()
    });
    const finishedSession = (result.structuredContent?.session as ReadingSession | undefined)
      ?? sessionBundle.session;
    const bookmark = result.structuredContent?.bookmark as SessionBundle["bookmarks"][number] | undefined;
    const mergeFinishedBundle = <T extends SessionBundle | BookshelfItem>(bundle: T): T => ({
      ...bundle,
      session: finishedSession,
      ...(bookmark && !bundle.bookmarks.some((item) => item.id === bookmark.id)
        ? { bookmarks: [...bundle.bookmarks, bookmark] }
        : {})
    });
    setSessionBundle((current) =>
      current?.session.id === finishedSession.id ? mergeFinishedBundle(current) : current
    );
    setRecent((items) =>
      items.map((item) =>
        item.session.id === finishedSession.id ? mergeFinishedBundle(item) : item
      )
    );
    setToast(`今天看到${finishedSession.userCurrentPosition.label}，下次继续。`);
    setScreen("home");
  }

  async function saveBookmark() {
    if (!sessionBundle) return;
    const result = await callTool("save_bookmark", {
      sessionId: sessionBundle.session.id,
      position: sessionBundle.session.userCurrentPosition,
      operationId: crypto.randomUUID()
    });
    const bookmark = result.structuredContent?.bookmark as any;
    if (bookmark) appendSessionRecord(sessionBundle.session.id, { bookmarks: [bookmark] });
    setOverlay(null);
    setToast("书签已经夹好。");
  }

  async function openDiary() {
    if (!sessionBundle) return;
    setDiaryText("");
    setDiaryContext({
      ...sessionBundle,
      summaryHints: []
    });
    setOverlay("diary");
    try {
      const result = await callTool("generate_diary_context", {
        sessionId: sessionBundle.session.id
      });
      setDiaryContext(result.structuredContent?.diaryContext ?? {
        ...sessionBundle,
        summaryHints: []
      });
    } catch {
      setToast("日记素材没刷新成功，先用当前阅读记录写也可以。" );
    }
  }

  async function writeDiary() {
    if (!sessionBundle || !diaryContext || diaryLoading) return;
    setDiaryLoading(true);
    try {
      const quotes = Array.isArray(diaryContext.quotes)
        ? diaryContext.quotes.map((item: { content?: string }) => item.content).filter(Boolean)
        : [];
      const reactions = Array.isArray(diaryContext.reactions)
        ? diaryContext.reactions.map((item: { content?: string }) => item.content).filter(Boolean)
        : [];
      const prompt = [
        `为小安写一篇今天的共读小窝日记。作品：《${sessionBundle.session.title}》。`,
        `读到：${sessionBundle.session.userCurrentPosition.label}。`,
        quotes.length ? `今天留下的摘录：\n${quotes.slice(-8).join("\n")}` : "今天没有单独保存摘录。",
        reactions.length ? `今天的吐槽与感受：\n${reactions.slice(-8).join("\n")}` : "今天没有单独保存吐槽。",
        "写得像我们一起读完后留下的温暖记录，具体但不要虚构，约 300–600 字。"
      ].join("\n\n");
      const result = await callTool("generate_diary_context", {
        sessionId: sessionBundle.session.id,
        mode: "diary",
        prompt: limitGenerationPrompt(prompt)
      });
      const generatedText = result.structuredContent?.generatedText;
      if (typeof generatedText !== "string" || !generatedText.trim()) {
        throw new Error("Missing generated diary");
      }
      setDiaryText(generatedText.trim());
      setToast("今天的小窝日记写好啦。" );
    } catch {
      setToast("这次日记没有生成成功，按钮已经恢复，可以再试一次。" );
    } finally {
      setDiaryLoading(false);
    }
  }

  async function openReadingMemory() {
    if (!sessionBundle) return;
    setOverlay("memory");
    await loadReadingMemory(sessionBundle.session.id);
  }

  async function openSkillForge() {
    if (!sessionBundle) return;
    setOverlay("skill-forge");
    setSkillForgeLoading(true);
    try {
      const result = await callTool("list_companion_comments", {
        sessionId: sessionBundle.session.id,
        scope: "recent",
        limit: 1
      });
      setSkillCandidates(
        Array.isArray(result.structuredContent?.skillCandidates)
          ? (result.structuredContent.skillCandidates as SkillCandidate[])
          : []
      );
      setReadingMemories(
        Array.isArray(result.structuredContent?.memories)
          ? (result.structuredContent.memories as ReadingMemory[])
          : []
      );
      setReadingFacts(
        Array.isArray(result.structuredContent?.facts)
          ? (result.structuredContent.facts as ReadingFactCard[])
          : []
      );
    } catch {
      setToast("读后炼制记录暂时没有读取成功。");
    } finally {
      setSkillForgeLoading(false);
    }
  }

  async function requestSkillForge() {
    if (!sessionBundle || skillForgeLoading) return;
    setSkillForgeLoading(true);
    const session = sessionBundle.session;
    const end = session.userCurrentPosition.index;
    const total = session.userCurrentPosition.total ?? (
      session.type === "novel" ? chunks.length : mangaPages.length
    );
    const start = 1;
    try {
      const [annotationResult, historyResult] = await Promise.all([
        callTool("list_annotations_v23", { sessionId: session.id }).catch(
          () => ({ structuredContent: {} })
        ),
        callTool("list_companion_comments", {
          sessionId: session.id,
          scope: "history",
          limit: 100
        }).catch(() => ({ structuredContent: {} }))
      ]);
      const annotationContent = annotationResult.structuredContent as
        | Record<string, unknown>
        | undefined;
      const historyContent = historyResult.structuredContent as
        | Record<string, unknown>
        | undefined;
      const allAnnotations = Array.isArray(annotationContent?.annotations)
        ? (annotationContent.annotations as ReadingAnnotation[])
        : annotations;
      const allComments = Array.isArray(historyContent?.comments)
        ? (historyContent.comments as CompanionComment[])
        : companionComments;
      const body = session.type === "novel"
        ? chunks
            .slice(0, end)
            .map((chunk, index) => `【第 ${index + 1} 段】\n${chunk}`)
            .join("\n\n")
        : `已读至${session.userCurrentPosition.label}。当前页面描述：${pageDescription || "未填写"}`;
      const snapshot = buildChapterSnapshot({
        sessionId: session.id,
        bookTitle: session.title,
        readingType: session.type,
        rangeStart: start,
        rangeEnd: end,
        ...(total > 0 ? { totalUnits: total } : {}),
        body,
        annotations: allAnnotations,
        comments: allComments,
        quotes: sessionBundle.quotes,
        reactions: sessionBundle.reactions,
        memories: readingMemories,
        facts: readingFacts
      });
      const cached = skillCandidates.find(
        (candidate) => candidate.analysisFingerprint === snapshot.fingerprint
      );
      if (cached) {
        setSkillCandidates((current) => [
          cached,
          ...current.filter((item) => item.id !== cached.id)
        ]);
        setToast("这份快照没有变化，直接用了上次的炼制结果，没有重复耗额度。");
        return;
      }
      const generation = await callTool("generate_diary_context", {
        sessionId: session.id,
        mode: "skill_forge",
        prompt: limitGenerationPrompt(
          buildSkillForgePrompt(snapshot, { bodyLimit: 12_000, compact: true })
        )
      });
      const generatedText = generation.structuredContent?.generatedText;
      const draft = typeof generatedText === "string"
        ? parseSkillForgeDraft(generatedText)
        : null;
      if (!draft) {
        setToast("这次 P3 没拿到完整判定，没有留下半成品；按钮已经恢复。" );
        return;
      }
      const candidatePayload = toPersistedSkillCandidate(snapshot, draft);
      const result = await callCompatSaveQuote({
        sessionId: session.id,
        position: session.userCurrentPosition,
        kind: "skill-candidate",
        payload: candidatePayload,
        operationId: `skill-candidate-v33:${snapshot.fingerprint}`
      });
      const saved = result.structuredContent?.skillCandidate as SkillCandidate | undefined;
      if (!saved) throw new Error("Missing persisted skill candidate");
      setSkillCandidates((current) => [
        saved,
        ...current.filter((item) => item.id !== saved.id)
      ]);
      setToast(
        saved.verdict === "forge_skill"
          ? "这段确实有可复用的方法，Skill 候选已经做好，等小安审阅。"
          : saved.verdict === "knowledge_only"
            ? "这段更适合留作知识卡，没有硬炼成 Skill。"
            : "现在材料还不够，先继续读，Daddy没有硬编。"
      );
    } catch {
      setToast("读后炼制暂时没有保存成功，没有留下半成品。");
    } finally {
      setSkillForgeLoading(false);
    }
  }

  async function copySkillCandidate(candidate: SkillCandidate) {
    if (!candidate.skillMarkdown) return;
    try {
      await navigator.clipboard.writeText(candidate.skillMarkdown);
      setToast("SKILL.md 候选已经复制；安装前还会再让小安确认。");
    } catch {
      setToast("浏览器没给剪贴板权限，可以展开预览后手动复制。");
    }
  }

  async function requestReadingMemoryCapture() {
    if (!sessionBundle || memoryLoading) return;
    setMemoryLoading(true);
    const session = sessionBundle.session;
    const end = session.userCurrentPosition.index;
    const previousSummary = readingMemories
      .filter((item) => item.kind === "chapter_summary" && item.rangeEnd !== undefined)
      .sort((left, right) => (right.rangeEnd ?? 0) - (left.rangeEnd ?? 0))[0];
    const start = Math.max(1, Math.min(end, (previousSummary?.rangeEnd ?? Math.max(0, end - 10)) + 1));
    const rangeText = session.type === "novel"
      ? chunks
          .slice(start - 1, end)
          .map((chunk, offset) => `【第 ${start + offset} 段】\n${chunk}`)
          .join("\n\n")
      : `漫画${session.userCurrentPosition.label}；请结合已经同步的页面描述与共读记录整理。`;
    const [annotationResult, historyResult] = await Promise.all([
      callTool("list_annotations_v23", { sessionId: session.id }).catch(
        () => ({ structuredContent: {} })
      ),
      callTool("list_companion_comments", {
        sessionId: session.id,
        scope: "history",
        limit: 100
      }).catch(() => ({ structuredContent: {} }))
    ]);
    const annotationContent = annotationResult.structuredContent as
      | Record<string, unknown>
      | undefined;
    const historyContent = historyResult.structuredContent as
      | Record<string, unknown>
      | undefined;
    const allAnnotations = Array.isArray(annotationContent?.annotations)
      ? (annotationContent.annotations as ReadingAnnotation[])
      : annotations;
    const historicalComments = Array.isArray(historyContent?.comments)
      ? (historyContent.comments as CompanionComment[])
      : companionComments;
    const rangeAnnotations = allAnnotations.filter(
      (item) => item.position.index >= start && item.position.index <= end
    );
    const rangeComments = historicalComments.filter(
      (item) => item.position.index >= start && item.position.index <= end
    );
    const chapterLabel = session.type === "novel"
      ? `第 ${start}–${end} 段`
      : session.userCurrentPosition.label;
    try {
      const prompt = buildReadingMemoryCapturePrompt({
          title: session.title,
          chapterLabel,
          rangeStart: start,
          rangeEnd: end,
          text: rangeText,
          annotations: rangeAnnotations,
          companionComments: rangeComments,
          activeMemories: readingMemories,
          activeFacts: readingFacts
        });
      const generated = await callTool("generate_diary_context", {
        sessionId: session.id,
        mode: "memory",
        prompt: limitGenerationPrompt(prompt)
      });
      const sampled = generated.structuredContent?.generatedText;
      const draft = typeof sampled === "string"
        ? parseReadingMemoryCaptureDraft(sampled, rangeText)
        : null;
      if (!draft) {
        setToast("这次卡内整理没有拿到有效内容，没有写入任何东西。再点一次就好。");
        return;
      }

      const savedMemories: ReadingMemory[] = [];
      const savedFacts: ReadingFactCard[] = [];
      const operationBase = `${session.id}-${start}-${end}-${crypto.randomUUID()}`;
      for (const [index, item] of draft.memories.entries()) {
        const previous = readingMemories.find(
          (memory) =>
            memory.status === "active" &&
            memory.kind === item.kind &&
            memory.scope === item.scope &&
            (item.scope === "book" || memory.chapterLabel === chapterLabel)
        );
        const result = await callCompatSaveQuote({
          sessionId: session.id,
          position: session.userCurrentPosition,
          kind: "memory",
          payload: {
            kind: item.kind,
            scope: item.scope,
            ...(item.scope === "chapter" ? { chapterLabel, rangeStart: start, rangeEnd: end } : {}),
            content: item.content,
            source: "daddy_read",
            ...(previous ? { supersedesId: previous.id } : {})
          },
          operationId: `reading-memory-v32:${operationBase}:${item.kind}:${index}`
        });
        const saved = result.structuredContent?.memory as ReadingMemory | undefined;
        if (!saved) throw new Error("Missing persisted reading memory");
        savedMemories.push(saved);
      }
      for (const [index, item] of draft.facts.entries()) {
        const previous = readingFacts.find(
          (fact) => fact.status === "active" && fact.subject === item.subject
        );
        const result = await callCompatSaveQuote({
          sessionId: session.id,
          position: session.userCurrentPosition,
          kind: "fact",
          payload: {
            subject: item.subject,
            fact: item.fact,
            status: "active",
            source: "daddy_read",
            position: session.userCurrentPosition,
            ...(previous ? { supersedesId: previous.id } : {})
          },
          operationId: `reading-fact-v32:${operationBase}:${index}`
        });
        const saved = result.structuredContent?.fact as ReadingFactCard | undefined;
        if (!saved) throw new Error("Missing persisted reading fact");
        savedFacts.push(saved);
      }

      setReadingMemories((current) => [
        ...savedMemories,
        ...current.filter(
          (item) =>
            !savedMemories.some(
              (saved) => item.id === saved.id || item.id === saved.supersedesId
            )
        )
      ]);
      setReadingFacts((current) => [
        ...savedFacts,
        ...current.filter(
          (item) =>
            !savedFacts.some(
              (saved) => item.id === saved.id || item.id === saved.supersedesId
            )
        )
      ]);
      setToast(draft.message ?? "这一段的长期记忆已经直接收进小窝啦。");
    } catch (error) {
      console.warn("Failed to capture reading memory in-card", error);
      setToast("记忆只在原卡片里保存，但这次写入失败了；没有跳去聊天，也没有新开卡片。");
    } finally {
      setMemoryLoading(false);
    }
  }

  async function editReadingMemory(memory: ReadingMemory, content: string) {
    try {
      const result = await callCompatSaveQuote({
        sessionId: memory.sessionId,
        position: sessionBundle?.session.userCurrentPosition ?? {
          kind: "paragraph",
          index: memory.rangeEnd ?? memory.rangeStart ?? 1,
          label: memory.chapterLabel ?? "阅读记忆"
        },
        kind: "memory",
        payload: {
          kind: memory.kind,
          scope: memory.scope,
          ...(memory.chapterLabel ? { chapterLabel: memory.chapterLabel } : {}),
          ...(memory.rangeStart !== undefined ? { rangeStart: memory.rangeStart } : {}),
          ...(memory.rangeEnd !== undefined ? { rangeEnd: memory.rangeEnd } : {}),
          content,
          source: "user_edit",
          supersedesId: memory.id
        },
        operationId: `reading-memory-v32:${crypto.randomUUID()}`
      });
      const saved = result.structuredContent?.memory as ReadingMemory | undefined;
      if (!saved) throw new Error("Missing revised memory");
      setReadingMemories((current) => [
        saved,
        ...current.filter((item) => item.id !== memory.id && item.id !== saved.id)
      ]);
      setToast("记忆卡已经按小安的版本修订，旧版也保留着。");
    } catch {
      setToast("记忆卡没有修订成功，请重试。");
    }
  }

  async function editReadingFact(fact: ReadingFactCard, content: string) {
    try {
      const result = await callCompatSaveQuote({
        sessionId: fact.sessionId,
        position: fact.position ?? sessionBundle?.session.userCurrentPosition ?? {
          kind: "paragraph",
          index: 1,
          label: "阅读事实"
        },
        kind: "fact",
        payload: {
          subject: fact.subject,
          fact: content,
          status: "active",
          source: "user_edit",
          ...(fact.position ? { position: fact.position } : {}),
          supersedesId: fact.id
        },
        operationId: `reading-fact-v32:${crypto.randomUUID()}`
      });
      const saved = result.structuredContent?.fact as ReadingFactCard | undefined;
      if (!saved) throw new Error("Missing revised fact");
      setReadingFacts((current) => [
        saved,
        ...current.filter((item) => item.id !== fact.id && item.id !== saved.id)
      ]);
      setToast("事实卡已经修订，旧版没有被悄悄覆盖。");
    } catch {
      setToast("事实卡没有修订成功，请重试。");
    }
  }

  async function completeWork() {
    if (!sessionBundle) return;
    const result = await callTool("complete_reading_session", {
      sessionId: sessionBundle.session.id,
      finalPosition: sessionBundle.session.userCurrentPosition
    });
    const completed = result.structuredContent?.session as ReadingSession | undefined;
    if (completed) setSessionBundle({ ...sessionBundle, session: completed });
    setOverlay(null);
    setToast("这部作品已经标记为完成。");
    setScreen("home");
  }

  async function changeRemember(value: boolean) {
    setRemembered(value);
    if (!sessionBundle) return;
    if (!value) {
      await cache.remove(sessionBundle.session.id).catch(() => undefined);
      return;
    }
    const sourceManifest = sessionBundle.session.sourceManifest;
    if (!sourceManifest) {
      setToast("正文来源尚未验证，暂时无法保存本设备缓存。");
      return;
    }
    if (sessionBundle.session.type === "novel") {
      await rememberNovel(sessionBundle.session, sourceText, chunks, sourceManifest);
    } else {
      await rememberManga(
        sessionBundle.session,
        mangaPages.map((page) => page.file),
        sourceManifest
      );
    }
  }

  async function clearCache() {
    if (!sessionBundle) return;
    await cache.remove(sessionBundle.session.id).catch(() => undefined);
    setRemembered(false);
    setToast(sessionBundle.session.type === "novel" ? "正文缓存已清除。" : "漫画缓存已清除。");
    setOverlay(null);
  }

  const readerProps = useMemo(() => ({
    onBack: () => {
      setReaderImmersive(false);
      setScreen("home" as const);
    },
    onSettings: () => setOverlay("cache" as const),
    onMore: () => setOverlay("more" as const)
  }), []);

  useEffect(() => {
    if (restoreAttempted.current || !restoredWidgetState?.sessionId) return;
    const item = recent.find((candidate) => candidate.session.id === restoredWidgetState.sessionId);
    if (!item) return;
    restoreAttempted.current = true;
    setReaderScrollTop(restoredWidgetState.scrollTop ?? 0);
    void continueReading(item);
  }, [recent, restoredWidgetState]);

  const usingLargeNovelPreview =
    setupType === "novel" &&
    sourceText.length > LARGE_NOVEL_TEXTAREA_PREVIEW_CHARS &&
    (importProgress.fileSize ?? 0) > LARGE_NOVEL_TEXTAREA_PREVIEW_BYTES;
  const sourceTextInputValue = usingLargeNovelPreview
    ? `${sourceText.slice(0, LARGE_NOVEL_TEXTAREA_PREVIEW_CHARS)}\n\n（大文件已读取，输入框只显示预览；进入阅读时会使用完整正文。）`
    : sourceText;

  if (widgetCollapsed) {
    return (
      <main className="widget-collapsed" aria-label="已收起的共读小窝">
        <div>
          <strong>共读小窝已收起</strong>
          <span>{sessionBundle?.session.title ?? "需要时再打开，不会丢进度。"}</span>
        </div>
        <button type="button" onClick={() => setWidgetCollapsed(false)}>重新打开</button>
      </main>
    );
  }

  return (
    <div className="app">
      <span
        aria-label="共读小窝版本 v80"
        style={{
          position: "fixed",
          left: 8,
          bottom: 6,
          zIndex: 9999,
          pointerEvents: "none",
          fontSize: 10,
          letterSpacing: "0.08em",
          opacity: 0.48
        }}
      >
        v80
      </span>
      {screen === "home" || screen === "setup" ? (
        <button
          type="button"
          className="appearance-toggle"
          aria-label={themeMode === "dark" ? "切换为白天模式" : "切换为夜间模式"}
          title={themeMode === "dark" ? "白天模式" : "夜间模式"}
          onClick={() =>
            setThemeMode((current) => (current === "dark" ? "light" : "dark"))
          }
        >
          {themeMode === "dark" ? "☀︎" : "☾"}
        </button>
      ) : null}
      {screen === "home" ? (
        <Home
          bookshelf={recent}
          onNew={begin}
          onOpen={continueReading}
          onReimport={prepareReimport}
          onManage={(item) => void openBookManagement(item)}
        />
      ) : null}
      {screen === "setup" ? (
        <main className="setup-shell">
          <button className="back-link" onClick={() => setScreen("home")}>‹ 返回小窝</button>
          <h1>{setupType === "novel" ? "小说共读" : "漫画共读"}</h1>
          <p>{existingSession ? `继续《${existingSession.title}》` : "准备好内容，我们就一起开始。"}</p>
          <label>作品名<input aria-label="作品名" value={title} onChange={(e) => setTitle(e.target.value)} /></label>
          {setupType === "novel" ? (
            <div className="novel-source-field">
              <label htmlFor="novel-source-text">小说正文</label>
              <textarea
                id="novel-source-text"
                className="source-input"
                value={sourceTextInputValue}
                readOnly={usingLargeNovelPreview}
                onChange={(e) => {
                  setSourceText(e.target.value);
                  setImportProgress({ stage: "idle" });
                }}
                placeholder="粘贴 TXT 或 Markdown 文本"
              />
              {usingLargeNovelPreview ? (
                <p className="source-preview-note">
                  大文件已读取，正文不在输入框里完整展开，避免 iPad 卡住；进入阅读后会使用完整内容。
                </p>
              ) : null}
              <div className="source-import-row">
                <label className="source-import-button">
                  上传 TXT / Markdown
                  <input
                    aria-label="上传 TXT / Markdown"
                    type="file"
                    accept=".txt,.md,.markdown,text/plain,text/markdown"
                    onChange={(event) => {
                      importNovelFile(event.target.files?.[0]);
                      event.target.value = "";
                    }}
                  />
                </label>
                <span>目前支持 TXT / Markdown，更多格式后续支持。</span>
              </div>
              <ImportProgressPanel progress={importProgress} />
            </div>
          ) : (
            <label className="file-drop">导入漫画图片<input type="file" accept="image/*" multiple onChange={(e) => setSelectedFiles(Array.from(e.target.files ?? []))} /><span>{selectedFiles.length ? `已选择 ${selectedFiles.length} 张` : "点击选择多张图片"}</span></label>
          )}
          <label className="remember-row"><input type="checkbox" checked={remembered} onChange={(e) => setRemembered(e.target.checked)} />在本设备记住{setupType === "novel" ? "这本书" : "这部漫画"}</label>
          <p className="privacy-note">勾选后会在本设备保留一份加速缓存；原文也会经私密接口保存到你的私人云端，供网页端与 iPad 恢复，不会生成公开链接。</p>
          {existingSession ? (
            <section className="setup-companion-summary" aria-label="Daddy最近短评">
              <div>
                <strong>Daddy最近短评</strong>
                <span>重新导入正文后，陪读 Dock 会继续显示这些短评。</span>
              </div>
              {companionLoading ? <p>正在看看Daddy留下了什么……</p> : null}
              {!companionLoading && companionError ? <p>{companionError}</p> : null}
              {!companionLoading && !companionError && companionComments.length === 0 ? (
                <p>Daddy还没留下短评。</p>
              ) : null}
              {!companionLoading && !companionError
                ? companionComments.slice(0, 3).map((comment) => (
                    <article key={comment.id} className="setup-companion-comment">
                      <span>{comment.position.label}</span>
                      <p>
                        {comment.mode === "deep_analysis"
                          ? DEEP_ANALYSIS_DOCK_TEXT
                          : comment.text}
                      </p>
                    </article>
                  ))
                : null}
            </section>
          ) : null}
          <button
            className="action-primary wide-button"
            disabled={startReadingInFlight}
            onClick={() => void submitReadingSetup()}
          >
            {startReadingInFlight ? "正在进入…" : "进入阅读小窝"}
          </button>
        </main>
      ) : null}
      {screen === "novel" && sessionBundle ? (
        <NovelReader
          session={sessionBundle.session}
          chunks={chunks}
          onPosition={changePosition}
          onLook={requestNovelSync}
          onSaveQuote={saveQuote}
          annotations={annotations}
          annotationFavorites={annotationFavorites}
          annotationsLoading={annotationsLoading}
          annotationsError={annotationsError || undefined}
          annotationSaving={annotationSaving}
          pendingDaddyAnnotationIds={pendingDaddyAnnotationIds}
          liveReadingState={liveReadingState}
          onCreateAnnotation={createReadingAnnotation}
          onReplyAnnotation={(annotationId, text) =>
            void replyToReadingAnnotation(annotationId, text)
          }
          onToggleAnnotationFavorite={(annotationId, messageId, favorite) =>
            void toggleAnnotationFavorite(annotationId, messageId, favorite)
          }
          onFinish={finishToday}
          onFullscreen={() => void openFullscreenReader()}
          onCollapse={() => void collapseReaderWidget()}
          fullscreenLabel={readerImmersive ? "退出全屏" : "全屏阅读"}
          themeMode={themeMode}
          onToggleTheme={() =>
            setThemeMode((current) => (current === "dark" ? "light" : "dark"))
          }
          immersive={readerImmersive}
          displayMode={hostLayout.displayMode}
          companionComments={companionComments}
          companionLoading={companionLoading}
          companionError={companionError || undefined}
          companionLayout={hostLayout.layout}
          companionLayoutRevision={hostLayout.revision}
          syncRequestInFlight={syncRequestInFlight || Boolean(syncJob)}
          canRequestPip={hostLayout.canRequestPip}
          onRequestPip={() => void requestReaderPip()}
          pendingCommentDraft={companionDraftForSave}
          pendingCommentSaving={pendingCommentSaving}
          onSavePendingComment={(text) => void savePendingCompanionComment(text)}
          onClearCompanionComments={() => void clearRecentCompanionComments()}
          initialScrollTop={readerScrollTop}
          onScrollPosition={setReaderScrollTop}
          {...readerProps}
        />
      ) : null}
      {screen === "manga" && sessionBundle ? (
        <MangaReader
          session={sessionBundle.session}
          pages={mangaPages}
          description={pageDescription}
          note={userNote}
          onDescription={setPageDescription}
          onNote={setUserNote}
          onPosition={changePosition}
          onLook={requestMangaSync}
          onSaveReaction={saveReaction}
          onFinish={finishToday}
          onFullscreen={() => void openFullscreenReader()}
          onCollapse={() => void collapseReaderWidget()}
          fullscreenLabel={readerImmersive ? "退出全屏" : "全屏阅读"}
          themeMode={themeMode}
          onToggleTheme={() =>
            setThemeMode((current) => (current === "dark" ? "light" : "dark"))
          }
          immersive={readerImmersive}
          displayMode={hostLayout.displayMode}
          companionComments={companionComments}
          companionLoading={companionLoading}
          companionError={companionError || undefined}
          companionLayout={hostLayout.layout}
          companionLayoutRevision={hostLayout.revision}
          syncRequestInFlight={syncRequestInFlight || Boolean(syncJob)}
          canRequestPip={hostLayout.canRequestPip}
          onRequestPip={() => void requestReaderPip()}
          pendingCommentDraft={companionDraftForSave}
          pendingCommentSaving={pendingCommentSaving}
          onSavePendingComment={(text) => void savePendingCompanionComment(text)}
          onClearCompanionComments={() => void clearRecentCompanionComments()}
          initialScrollTop={readerScrollTop}
          onScrollPosition={setReaderScrollTop}
          {...readerProps}
        />
      ) : null}
      {overlay === "cache" && sessionBundle ? <CacheSettings type={sessionBundle.session.type} remembered={remembered} liveReadingEnabled={sessionBundle.session.liveReadingEnabled} onRememberChange={changeRemember} onLiveReadingChange={(enabled) => void changeLiveReading(enabled)} onClear={clearCache} onClose={() => setOverlay(null)} /> : null}
      {overlay === "more" && sessionBundle ? (
        <MoreActions
          preferences={sessionBundle.session.sessionPreferences}
          liveReadingEnabled={sessionBundle.session.liveReadingEnabled}
          preferenceSaving={preferenceSaving}
          quickActionDisabled={syncRequestInFlight}
          onPreferencesChange={(patch) => void updateReadingPreferences(patch)}
          onQuickAction={(mode, length) => void runReadingQuickAction(mode, length)}
          onBookmark={saveBookmark}
          onDiary={openDiary}
          onMemory={() => void openReadingMemory()}
          onSkillForge={() => void openSkillForge()}
          onComplete={completeWork}
          onClose={() => setOverlay(null)}
        />
      ) : null}
      {overlay === "diary" && diaryContext ? (
        <DiaryPreview
          context={diaryContext}
          diaryText={diaryText}
          loading={diaryLoading}
          onWrite={() => void writeDiary()}
          onClose={() => setOverlay(null)}
        />
      ) : null}
      {overlay === "memory" && sessionBundle ? (
        <ReadingMemorySheet
          memories={readingMemories}
          facts={readingFacts}
          loading={memoryLoading}
          onRefresh={() => void loadReadingMemory(sessionBundle.session.id)}
          onCapture={() => void requestReadingMemoryCapture()}
          onEditMemory={(memory, content) => void editReadingMemory(memory, content)}
          onEditFact={(fact, content) => void editReadingFact(fact, content)}
          onClose={() => setOverlay(null)}
        />
      ) : null}
      {overlay === "skill-forge" && sessionBundle ? (
        <SkillForgeSheet
          candidates={skillCandidates}
          loading={skillForgeLoading}
          onForge={() => void requestSkillForge()}
          onCopy={(candidate) => void copySkillCandidate(candidate)}
          onClose={() => setOverlay(null)}
        />
      ) : null}
      {overlay === "management" && managedBook ? (
        <BookManagementSheet
          bundle={managedBook}
          comments={historyComments}
          favorites={managedFavorites}
          historyHasMore={Boolean(historyCursor)}
          historyLoading={historyLoading}
          onLoadMoreHistory={() => void loadMoreCommentHistory()}
          onRename={(title) => void renameManagedBook(title)}
          onStatus={(status) => void setManagedBookStatus(status)}
          onClearComments={(scope) => void clearManagedComments(scope)}
          onDelete={(options) => void deleteManagedBook(options)}
          onClose={() => {
            setManagedBook(null);
            setOverlay(null);
          }}
        />
      ) : null}
      {syncChoiceOpen && sessionBundle ? (
        <SyncChoiceSheet
          assistantLabel={sessionBundle.session.assistantSyncedPosition?.label ?? "开头"}
          userLabel={sessionBundle.session.userCurrentPosition.label}
          recentLabel={sessionBundle.session.type === "manga" ? "补最近 3 页" : "补最近 5 章"}
          onFull={() =>
            void (sessionBundle.session.type === "manga"
              ? startMangaCatchUp()
              : startFullCatchUp())
          }
          onCurrent={() => {
            setSyncChoiceOpen(false);
            void (sessionBundle.session.type === "manga"
              ? lookAtManga()
              : lookAtNovel(
                  chunks[sessionBundle.session.userCurrentPosition.index - 1] ?? "",
                  ""
                ));
          }}
          onRecent={() =>
            void (sessionBundle.session.type === "manga"
              ? startMangaCatchUp(
                  Math.max(1, sessionBundle.session.userCurrentPosition.index - 2),
                  true
                )
              : sendRecentNovelContext())
          }
          onCancel={() => setSyncChoiceOpen(false)}
        />
      ) : null}
      {syncJob && syncJob.mode !== "live_reading" ? (
        <SyncProgressSheet
          job={syncJob}
          onConfirm={() => void confirmSyncBatch()}
          onRetry={() => void sendSyncBatch(syncJob)}
          onCancel={() => void cancelCurrentSync()}
        />
      ) : null}
      {toast ? <div className="toast" role="status">{toast}</div> : null}
    </div>
  );
}

function createLocalSession(title: string, type: ReadingType): ReadingSession {
  const now = new Date().toISOString();
  return {
    id: crypto.randomUUID(),
    title,
    type,
    status: "active",
    userCurrentPosition: makePosition(type, 1),
    assistantSyncedPosition: null,
    liveReadingEnabled: false,
    sessionPreferences: structuredClone(DEFAULT_SESSION_PREFERENCES),
    sourceManifest: null,
    createdAt: now,
    updatedAt: now,
    lastReadAt: now
  };
}

function readInitialTheme(): ThemeMode {
  try {
    const stored = window.localStorage.getItem("ss-reading-theme");
    if (stored === "light" || stored === "dark") return stored;
  } catch {
    // Fall through to the host or system preference.
  }
  if (window.openai?.theme === "light" || window.openai?.theme === "dark") {
    return window.openai.theme;
  }
  return window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function formatCloudUploadDiagnostics(
  diagnostics: CloudUploadDiagnostics | undefined,
  extra: {
    setSourceManifestCalled?: boolean;
    setSourceManifestStatus?: "not_called" | "success" | "failure";
    cloudStatus?: string;
  } = {}
) {
  if (!diagnostics) return "云端正文请求失败";
  return [
    `bridgeToolAvailable=${diagnostics.bridgeToolAvailable ? "yes" : "no"}`,
    `bridgeUploadStarted=${diagnostics.bridgeUploadStarted ? "yes" : "no"}`,
    `bridgeUploadStatus=${diagnostics.bridgeUploadStatus}`,
    diagnostics.bridgeUploadError ? `bridgeUploadError=${diagnostics.bridgeUploadError}` : "",
    `returnedCloudSyncEnabled=${diagnostics.returnedCloudSyncEnabled ? "yes" : "no"}`,
    `directUploadStarted=${diagnostics.directUploadStarted ? "yes" : "no"}`,
    `directUploadStatus=${diagnostics.directUploadStatus}`,
    diagnostics.directUploadError ? `directUploadError=${diagnostics.directUploadError}` : "",
    `setSourceManifestCalled=${extra.setSourceManifestCalled ? "yes" : "no"}`,
    `setSourceManifestStatus=${extra.setSourceManifestStatus ?? "not_called"}`,
    extra.cloudStatus ? `cloudStatus=${extra.cloudStatus}` : ""
  ].filter(Boolean).join("；");
}

function ImportProgressPanel({ progress }: { progress: ImportProgress }) {
  if (progress.stage === "idle") return null;
  return (
    <section className="import-progress" aria-label="导入诊断">
      <strong>导入诊断</strong>
      <p>阶段：{importStageLabel(progress.stage)}</p>
      {progress.fileName ? <p>文件：{progress.fileName}</p> : null}
      {typeof progress.fileSize === "number" ? <p>File.size：{formatBytes(progress.fileSize)}</p> : null}
      {typeof progress.decodedTextLength === "number" ? <p>decodedTextLength：{progress.decodedTextLength}</p> : null}
      <p>sourceEndpointBase：{progress.sourceEndpointBasePresent ? "present" : "missing"}</p>
      {progress.uploadStatus ? <p>upload：{progress.uploadStatus}</p> : null}
      {progress.sourceId ? <p>sourceId：{progress.sourceId}</p> : null}
      {typeof progress.sizeBytes === "number" ? <p>sizeBytes：{progress.sizeBytes}</p> : null}
      {typeof progress.paragraphCount === "number" ? <p>paragraphCount：{progress.paragraphCount}</p> : null}
      {progress.sessionId ? <p>sessionId：{progress.sessionId}</p> : null}
      {progress.indexedDbStatus ? <p>IndexedDB：{progress.indexedDbStatus}</p> : null}
      {progress.screen ? <p>screen：{progress.screen}</p> : null}
      {progress.message ? <p>message：{progress.message}</p> : null}
    </section>
  );
}

function importStageLabel(stage: ImportProgress["stage"]) {
  const labels: Record<ImportProgress["stage"], string> = {
    idle: "等待",
    reading: "读取文件",
    ready: "读取完成",
    segmenting: "正在分段",
    creating_session: "创建 session",
    uploading: "上传云端",
    saving_manifest: "保存 manifest",
    saving_cache: "保存本机缓存",
    done: "完成",
    failed: "失败"
  };
  return labels[stage];
}

function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

function nextFrame() {
  return new Promise<void>((resolve) => {
    if (typeof window === "undefined") return resolve();
    window.setTimeout(resolve, 0);
  });
}

function deriveSourceEndpointBase(): string {
  if (typeof window === "undefined") return "/source";
  const match = window.location.pathname.match(/\/mcp\/([^/]+)/);
  if (!match) return "/source";
  return `/source/${match[1]}`;
}

function buildLiveReadingOperationId(
  sessionId: string,
  positionKind: string,
  positionIndex: number,
  mode: string,
  length: string
): string {
  return `live-v58-${sessionId}-${positionKind}-${positionIndex}-${mode}-${length}`;
}

async function restoreMangaPages(
  session: ReadingSession,
  cloudSourceClient: CloudSourceClient
): Promise<MangaPage[]> {
  const sourceManifest = session.sourceManifest;
  const pages = sourceManifest?.cloudSync.pages;
  if (!sourceManifest || !pages?.length) {
    throw new Error("Missing manga cloud page metadata");
  }
  const restoredPages = await Promise.all(
    [...pages]
      .sort((left, right) => left.index - right.index)
      .map(async (page) => {
        const restored = await cloudSourceClient.restoreMangaPage({
          sessionId: session.id,
          pageIndex: page.index
        });
        const file = new File([restored.blob], `page-${page.index}`, {
          type: restored.blob.type || page.mimeType
        });
        return {
          file,
          url: URL.createObjectURL(file)
        };
      })
  );
  return restoredPages;
}

function ensureSessionDefaults(session: ReadingSession): ReadingSession {
  return {
    ...session,
    sessionPreferences:
      session.sessionPreferences ?? structuredClone(DEFAULT_SESSION_PREFERENCES),
    sourceManifest: session.sourceManifest ?? null
  };
}

function makePosition(
  type: ReadingType,
  index: number,
  total?: number,
  novelChunks?: string[]
): ReadingPosition {
  return {
    kind: type === "novel" ? "paragraph" : "page",
    index,
    ...(total ? { total } : {}),
    label: type === "novel"
      ? novelReadingPositionLabel(novelChunks ?? [], index)
      : `第 ${index} 页`
  };
}

function readReadingPosition(value: unknown): ReadingPosition | undefined {
  if (!value || typeof value !== "object") return undefined;
  const candidate = value as Record<string, unknown>;
  if (
    (candidate.kind !== "paragraph" && candidate.kind !== "page") ||
    typeof candidate.index !== "number" ||
    !Number.isInteger(candidate.index) ||
    candidate.index < 1 ||
    typeof candidate.label !== "string"
  ) return undefined;
  const total = candidate.total;
  return {
    kind: candidate.kind,
    index: candidate.index,
    label: candidate.label,
    ...(typeof total === "number" && Number.isInteger(total) && total > 0
      ? { total }
      : {})
  };
}

async function rememberNovel(
  session: ReadingSession,
  sourceText: string,
  chunks: string[],
  sourceManifest: SourceManifest
) {
  const value: NovelLocalCache = {
    metadata: {
      sessionId: session.id,
      type: "novel",
      title: session.title,
      cacheVersion: 2,
      remembered: true,
      itemCount: chunks.length,
      sourceManifest,
      approximateBytes: new Blob([sourceText]).size,
      updatedAt: new Date().toISOString()
    },
    sourceText,
    chunks
  };
  await cache.put(value);
}

async function rememberManga(
  session: ReadingSession,
  files: File[],
  sourceManifest: SourceManifest
) {
  const value: MangaLocalCache = {
    metadata: {
      sessionId: session.id,
      type: "manga",
      title: session.title,
      cacheVersion: 2,
      remembered: true,
      itemCount: files.length,
      sourceManifest,
      approximateBytes: files.reduce((sum, file) => sum + file.size, 0),
      updatedAt: new Date().toISOString()
    },
    pages: files.map((file, index) => ({
      index: index + 1,
      fileName: file.name,
      mimeType: file.type,
      blob: file
    }))
  };
  await cache.put(value);
}

function getSourceContext(sourceManifest: SourceManifest | null | undefined) {
  if (!sourceManifest) return undefined;
  return {
    contentHash: sourceManifest.contentHash,
    segmentationVersion: sourceManifest.segmentationVersion,
    ...(sourceManifest.paragraphCount !== undefined
      ? { paragraphCount: sourceManifest.paragraphCount }
      : {}),
    ...(sourceManifest.pageCount !== undefined
      ? { pageCount: sourceManifest.pageCount }
      : {})
  };
}

function encodeAnnotationQuoteNote(anchor: TextAnchor, comment?: string) {
  return `${ANNOTATION_QUOTE_NOTE_PREFIX}${JSON.stringify({
    ...(anchor.startOffset !== undefined ? { startOffset: anchor.startOffset } : {}),
    ...(anchor.endOffset !== undefined ? { endOffset: anchor.endOffset } : {}),
    ...(anchor.prefix !== undefined ? { prefix: anchor.prefix } : {}),
    ...(anchor.suffix !== undefined ? { suffix: anchor.suffix } : {}),
    ...(comment ? { comment } : {})
  })}`;
}

function limitGenerationPrompt(prompt: string): string {
  if (prompt.length <= 23_500) return prompt;
  return `${prompt.slice(0, 14_500)}\n\n【中间材料已压缩】\n\n${prompt.slice(-8_500)}`;
}

function sourceSyncBlockedMessage(sourceAvailability: SourceAvailability) {
  if (
    sourceAvailability === "local_only_missing" ||
    sourceAvailability === "cloud_missing" ||
    sourceAvailability === "cloud_restore_failed"
  ) {
    return "当前设备缺少正文缓存，请重新导入同一份内容后再同步。";
  }
  if (sourceAvailability === "mismatch") {
    return "当前正文版本与原 session 不一致，不能自动补课。";
  }
  if (sourceAvailability === "segmentation_mismatch") {
    return "当前正文分段与原 session 不一致，不能自动补课。";
  }
  return "正文来源尚未验证，暂时不能自动补课。";
}

function sourceReimportMessage(
  sourceAvailability: SourceAvailability,
  type: ReadingType
) {
  if (
    sourceAvailability === "local_only_missing" ||
    sourceAvailability === "cloud_missing" ||
    sourceAvailability === "cloud_restore_failed"
  ) {
    return type === "novel"
      ? "这本书的进度已同步，但当前设备还没有可用正文。请重新导入后同步到私人云端。"
      : "这部漫画的进度已同步，但当前设备还没有图片。请重新导入同一套漫画。";
  }
  if (sourceAvailability === "mismatch") {
    return "当前正文版本与原 session 不一致，可能导致段落错位。请重新导入正确版本。";
  }
  if (sourceAvailability === "segmentation_mismatch") {
    return "当前内容的分段版本不一致，请重新导入或重新分段。";
  }
  return "正文状态尚未验证，请在当前设备重新导入内容完成校验。";
}
