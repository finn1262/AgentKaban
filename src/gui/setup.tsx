import { createSignal, onCleanup, onMount } from "solid-js"
import {
  Command,
  MenuItem,
  Panel,
  SettingsPage,
  Style,
  TitlebarItem,
  type PanelTab,
  type Plugin,
} from "@opencode/plugin/gui"
import css from "./styles.css?inline"
import { definition } from "./definition"
import { App } from "./app"
import { Settings } from "./settings"
import { createKabanClient, errorText, subscribeChanged } from "./client"

export const setup: Plugin.Setup<typeof definition> = (ctx) => {
  const api = createKabanClient(ctx)
  const [summary, setSummary] = createSignal({ boards: 0, waiting: 0, running: 0 })

  const panelKey = () => ctx.id + ":agentkaban"

  const openBoard = (background = false) => {
    const session = ctx.sessions.current()
    if (!session) {
      ctx.layout.settings(ctx.id)
      return
    }
    ctx.layout.open(panelKey(), session, { background })
  }

  const refreshSummary = async () => {
    try {
      const value = await api.summary({})
      setSummary({ boards: value.boards, waiting: value.waitingLead, running: value.running })
    } catch {
      /* the desktop sidecar may still be starting */
    }
  }

  onMount(() => {
    void refreshSummary()
    const timer = setInterval(() => void refreshSummary(), 10_000)
    const off = subscribeChanged(api, () => void refreshSummary())
    onCleanup(() => {
      clearInterval(timer)
      off()
    })
  })

  ctx.add(Style, css)

  const tab: PanelTab = {
    id: "agentkaban",
    get title() {
      return ctx.t("panel.title")
    },
    closable: "compact",
    fallback: true,
  }

  ctx.add(Panel, {
    id: "agentkaban",
    region: "side",
    width: 720,
    mobile: {
      get title() {
        return ctx.t("panel.title")
      },
      order: 42,
      kind: "menu",
      icon: ctx.icons.kanban,
    },
    list: (input) => (input.open.includes("agentkaban") ? [tab] : []),
    render: (props) => <App session={props.session} />,
  })

  ctx.add(MenuItem, (): MenuItem => {
    const session = ctx.sessions.current()
    return {
      menu: "session.panel",
      id: "agentkaban",
      title: ctx.t("panel.title"),
      icon: ctx.icons.kanban,
      keybind: ctx.id + ".open",
      opened: !!session && ctx.layout.state(panelKey(), session) !== "closed",
      run: () => openBoard(false),
    }
  })

  ctx.add(Command, (): Command => ({
    id: "open",
    title: ctx.t("command.open"),
    group: ctx.t("command.category"),
    section: "navigation",
    bind: "mod+shift+k",
    slash: { name: "kaban" },
    featured: true,
    enabled: !!ctx.sessions.current(),
    run: () => openBoard(false),
  }))

  ctx.add(Command, (): Command => ({
    id: "halt",
    title: ctx.t("command.halt"),
    group: ctx.t("command.category"),
    section: "general",
    enabled: !!ctx.sessions.current(),
    run: async () => {
      const session = ctx.sessions.current()
      let boardID = ctx.stores.selected.value.boardID
      if (!boardID && session) {
        try {
          const found = await api.boards({ directory: session.directory })
          boardID = found.boards.find((board) => board.id === session.id)?.id ?? found.boards[0]?.id ?? ""
        } catch (cause) {
          ctx.toast.show({
            variant: "error",
            title: ctx.t("toast.error"),
            description: errorText(cause),
          })
          return
        }
      }
      if (!boardID) {
        ctx.toast.show({
          variant: "error",
          title: ctx.t("toast.error"),
          description: "No AgentKaban board in this session.",
        })
        return
      }
      try {
        await api.halt({ boardID, keep_results: true })
        ctx.toast.show({ variant: "success", title: ctx.t("toast.halted") })
        await refreshSummary()
      } catch (cause) {
        ctx.toast.show({
          variant: "error",
          title: ctx.t("toast.error"),
          description: errorText(cause),
        })
      }
    },
  }))

  ctx.add(Command, (): Command => ({
    id: "settings",
    title: ctx.t("command.settings"),
    group: ctx.t("command.category"),
    section: "general",
    run: () => ctx.layout.settings(ctx.id),
  }))

  ctx.add(TitlebarItem, (): TitlebarItem => {
    const value = summary()
    const label =
      value.waiting > 0
        ? value.waiting + " waiting"
        : value.running > 0
          ? value.running + " running"
          : ctx.t("panel.title")
    return {
      id: "agentkaban",
      label,
      title: ctx.t("command.open"),
      icon: ctx.icons.kanban,
      run: () => openBoard(true),
    }
  })

  ctx.add(SettingsPage, {
    id: "agentkaban",
    icon: ctx.icons.kanban,
    get title() {
      return ctx.t("settings.title")
    },
    get entries() {
      return [
        { id: "agentkaban-preset", title: ctx.t("settings.preset"), keywords: "preset strict balanced autonomous" },
        { id: "agentkaban-debounce", title: ctx.t("settings.debounce"), keywords: "debounce notice timeout" },
        { id: "agentkaban-concurrency", title: ctx.t("settings.concurrency"), keywords: "concurrency workers parallel" },
        { id: "agentkaban-budget", title: ctx.t("board.budget"), keywords: "budget tokens usd spend cap" },
      ]
    },
    render: () => <Settings />,
  })
}
