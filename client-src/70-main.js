function apply(ctx) {
  setClientContext(ctx)
  ctx.effect(() => ctx.locale.register(CHAT_NS, { zh: DICT_ZH, en: DICT_EN }), 'deepseek-chat-mode: dictionaries')
  ctx.effect(injectChatStyles, 'deepseek-chat-mode: styles')
  // TEMPORARY: trace any native click on this plugin's hidden file inputs.
  ctx.effect(() => installUploadDiagnostics(), 'deepseek-chat-mode: upload-diagnostics')
  // The shared Chat | Agent navigation: a root-scoped entry in the frame-wide
  // overlay, so it lives in the shell chrome and stays reachable from both
  // modes instead of being a floating control inside the Chat view.
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay',
    id: 'deepseek-chat-mode:mode-switch',
    order: 1,
    locale: CHAT_NS,
  }, ModeSwitch))
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay',
    id: 'deepseek-chat-mode',
    order: 5,
    locale: CHAT_NS,
  }, ChatRoot))
  // The Agent brand: keep the native name artwork but append the mode arrow.
  // The fixed-position menu and the stopped events leave New Session and the
  // macOS drag region untouched.
  ctx.slots.inject('sidebar.brand.name', () => ctx.slots.register({
    name: 'sidebar.brand.name',
    id: 'deepseek-chat-mode:agent-brand',
    locale: CHAT_NS,
    // The shipped official name occupies priority 0; the lowest priority
    // renders, so this entry shadows it and keeps the same artwork plus the
    // arrow.
    priority: -1,
  }, AgentBrandName))
  // Chat document tasks in the Session panel, against their Documents Agent
  // Session. Optional: the panel service may be absent from a composition.
  registerDocumentsActivity(ctx)
  if (chatStore.state.open || stored.pendingChats?.length || stored.unreadChats?.length) void ensureBoot()
}

if (typeof globalThis.__DSC_TEST_HOOK__ === 'function') {
  globalThis.__DSC_TEST_HOOK__({
    chatStore,
    chatActions,
    useChat,
    shallowEqual,
    createChatSelectorCache,
    openFilePicker,
    acceptFiles,
    registerFilePicker,
    currentMode,
    isModeSwitchLocked,
    installUploadDiagnostics,
    documentsActivityItems,
    ChatRoot,
    ModeSwitch,
    ModeMenu,
    AgentBrandName,
    SettingsDialog,
    VoiceInputSettings,
    voiceListInputs,
    voiceSetDevice,
    MemorySettingsPane,
    MemoryImportDialog,
    parseMemoryExport,
    MEMORY_IMPORT_PROMPT,
    memoryCategoryIds,
    memoryCategoryLabel,
    parseMemoryDate,
    HandoffDialog,
    HandoffWorkspaceCreator,
    NEW_WORKSPACE_OPTION,
    handoffWorkspaceSuggestion,
    workspaceNameFromTitle,
    workspaceFolderLeaf,
    workspaceDraftIssue,
    stripPathQuotes,
    pathParent,
    pathBasename,
    joinWorkspacePath,
    isAbsoluteWorkspacePath,
    AssistantMessage,
    ArtifactBlock,
    ArtifactPreviewDialog,
    sessionFileAddress,
    readPreviewFrames,
    dshPreviewAvailable,
    UserMessage,
    UserMessageEditor,
    VersionNav,
    SearchResults,
    ContextMenu,
    FolderPromptDialog,
    MoveChatDialog,
    FolderAddDialog,
    ArchiveDialog,
    ImportDialog,
    KnowledgeDialog,
    KnowledgePanel,
    ImportMemoryDialog,
    filterImportRows,
    importDateLabel,
    Composer,
    VoiceBanner,
    VoiceButton,
    encodeVoiceWave,
    formatVoiceClock,
    EmptyState,
    Sidebar,
    SidebarResizer,
    DeepSeekLockup,
    Markdown,
    parseMarkdown,
    renderBlock,
    renderInline,
    thinkingSeconds,
    thinkingDurationMs,
    chatPageIsBlank,
    readAgentPageState,
    clampSidebarWidth,
    greetingUserName,
    greetingText,
    pickGreetingIndex,
    canContinueReply,
    messageBodyText,
    menuPoint,
    organizeSidebar,
    byActivity,
    GREETINGS,
    SIDEBAR_MIN,
    SIDEBAR_MAX,
    SIDEBAR_DEFAULT,
    DICTS: { zh: DICT_ZH, en: DICT_EN },
    // Composer and model/tools surfaces.
    composerKeySends,
    collectMessageSources,
    answerText,
    citationMark,
    SourcePanel,
    SourceRow,
    ToolsMenu,
    ModelMenu,
    chatToolDefinitions,
    chatMenuTools,
    composerToolDefinitions,
    activeChatTools,
    registerChatTool,
    modelCatalog,
    modelById,
    modelCapability,
    modelEfforts,
    modelDisplayName,
    modelTriggerLabel,
    modelEffortLabel,
    modelNotes,
    modelChipLabel,
    currentModelChoice,
    // Rendering helpers, so the checks can exercise them without a browser.
    highlightCode,
    highlightLines,
    normalizeCodeLang,
    parseLatex,
    latexToNodes,
    LatexInline,
    LatexBlock,
    parseMermaid,
    mermaidLayout,
    MermaidDiagram,
  })
}
