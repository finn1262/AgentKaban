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
import css from "./board.css?inline"
import { definition } from "./definition"
import { Board } from "./board"
import { Settings } from "./settings"
import { boardClient, selectedDirectory } from "./client"

export const setup: Plugin.Setup<typeof definition> = (ctx) => {
  const api = boardClient(ctx)
  const [summary, setSummary] = createSignal({ needsReview: 0, running: 0, boards: 0 })

  let lastNeeds: number | undefined

  const projectDirectories = async () => {
    const directories = new Set<string>()
    const server = ctx.servers.get("sidecar")
    try {
      await server?.data.project.sync()
    } catch {
      /* best effort */
    }
    for (const project of server?.data.project.list() ?? []) directories.add(project.canonical)
    for (const session of ctx.sessions.list()) {
      const dir = session.location?.directory
      if (dir) directories.add(dir)
    }
    const current = ctx.sessions.current()?.directory
    if (current) directories.add(current)
    if (ctx.stores.selected.value.directory) directories.add(ctx.stores.selected.value.directory)
    for (const dir of ctx.stores.customProjects.value.directories) directories.add(dir)
    return [...directories]
  }

  const refreshSummary = async () => {
    try {
      const projects = await api.projects({ directories: await projectDirectories() })
      let needsReview = 0
      let running = 0
      let boards = 0
      for (const project of projects.projects) {
        if (!project.exists) continue
        boards += 1
        needsReview += project.needsReview
        running += project.counts.in_progress ?? 0
      }
      const next = { needsReview, running, boards }
      const before = lastNeeds
      lastNeeds = next.needsReview
      setSummary(next)
      if (before !== undefined && next.needsReview > before) {
        void ctx.attention.notify({
          title: ctx.t("notify.review.title"),
          message: ctx.t("notify.review.message", { count: next.needsReview }),
          id: "openkaban-review-" + next.needsReview,
        })
      }
    } catch {
      try {
        const next = await api.summary({})
        setSummary(next)
        lastNeeds = next.needsReview
      } catch {
        /* server still starting */
      }
    }
  }

  onMount(() => {
    void refreshSummary()
    const timer = setInterval(() => void refreshSummary(), 10_000)
    const off = api.events.on("changed", () => void refreshSummary())
    onCleanup(() => {
      clearInterval(timer)
      off()
    })
  })

  const openBoard = (background = true) => {
    const session = ctx.sessions.current()
    if (!session) {
      ctx.layout.settings(ctx.id)
      return
    }
    ctx.layout.open(ctx.id + ":board", session, { background })
  }

  const currentProject = () => selectedDirectory(ctx)

  const run = async (work: () => Promise<unknown>, success?: string) => {
    try {
      const value = await work()
      if (typeof value === "boolean" && value === false) {
        ctx.toast.show({ variant: "default", title: ctx.t("toast.triageBusy") })
        return false
      }
      if (success) ctx.toast.show({ variant: "success", title: success })
      return true
    } catch (error) {
      ctx.toast.show({
        variant: "error",
        title: ctx.t("toast.error"),
        description: error instanceof Error ? error.message : String(error),
      })
      return false
    }
  }

  ctx.add(Style, css)

  const boardTab: PanelTab = {
    id: "board",
    get title() {
      return ctx.t("panel.title")
    },
    closable: "compact",
    fallback: true,
  }

  ctx.add(Panel, {
    id: "board",
    region: "side",
    width: 620,
    mobile: {
      get title() {
        return ctx.t("panel.title")
      },
      order: 42,
      kind: "menu",
      icon: ctx.icons.kanban,
    },
    list: (input) => (input.open.includes("board") ? [boardTab] : []),
    render: (props) => <Board session={props.session} />,
  })

  ctx.add(MenuItem, (): MenuItem => {
    const session = ctx.sessions.current()
    return {
      menu: "session.panel",
      id: "board",
      title: ctx.t("panel.title"),
      icon: ctx.icons.kanban,
      keybind: ctx.id + ".open",
      opened: !!session && ctx.layout.state(ctx.id + ":board", session) !== "closed",
      run: () => openBoard(false),
    }
  })

  ctx.add(Command, (): Command => ({
    id: "open",
    title: ctx.t("command.open"),
    group: ctx.t("command.category"),
    section: "navigation",
    bind: "mod+shift+o",
    slash: { name: "kaban" },
    featured: true,
    enabled: !!ctx.sessions.current(),
    run: () => openBoard(false),
  }))

  ctx.add(Command, (): Command => ({
    id: "add",
    title: ctx.t("command.add"),
    group: ctx.t("command.category"),
    section: "general",
    slash: { name: "kaban-add", arguments: true },
    enabled: !!ctx.sessions.current(),
    run: async (input) => {
      const directory = currentProject()
      if (!directory) {
        ctx.toast.show({ variant: "default", title: ctx.t("toast.noSession") })
        return
      }
      const title = typeof input === "string" ? input.trim() : ""
      ctx.stores.compose.update((draft) => {
        draft.request += 1
        draft.directory = directory
        draft.title = title
      })
      openBoard(false)
    },
  }))

  ctx.add(Command, (): Command => ({
    id: "triage",
    title: ctx.t("command.triage"),
    group: ctx.t("command.category"),
    section: "general",
    enabled: !!ctx.sessions.current(),
    run: async () => {
      const directory = currentProject()
      if (!directory) return
      await run(() => api.triage({ directory }), ctx.t("toast.triage"))
    },
  }))

  ctx.add(Command, (): Command => ({
    id: "pause",
    title: ctx.t("command.pause"),
    group: ctx.t("command.category"),
    section: "general",
    enabled: !!ctx.sessions.current(),
    run: async () => {
      const directory = currentProject()
      if (!directory) return
      try {
        const { config } = await api.config({ directory })
        const paused = !config.paused
        await api.pause({ directory, paused })
        ctx.toast.show({
          variant: paused ? "default" : "success",
          title: paused ? ctx.t("toast.paused") : ctx.t("toast.resumed"),
        })
      } catch (error) {
        ctx.toast.show({ variant: "error", title: ctx.t("toast.error"), description: String(error) })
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
    const count = summary().needsReview
    const running = summary().running
    const label =
      count > 0
        ? String(count) + " " + ctx.t("board.needs")
        : running > 0
          ? String(running) + " " + ctx.t("board.workers")
          : ctx.t("panel.title")
    return {
      id: "review",
      label,
      title: ctx.t("command.open"),
      icon: ctx.icons.kanban,
      run: () => openBoard(true),
    }
  })

  ctx.add(SettingsPage, {
    id: "openkaban",
    icon: ctx.icons.kanban,
    get title() {
      return ctx.t("settings.title")
    },
    get entries() {
      return [
        { id: "openkaban-autonomy", title: ctx.t("settings.autonomy"), keywords: "autonomy strict balanced autonomous" },
        { id: "openkaban-paused", title: ctx.t("settings.paused"), keywords: "pause stop kill switch" },
        { id: "openkaban-agents", title: ctx.t("settings.planner") + " / " + ctx.t("settings.worker"), keywords: "agent planner worker" },
      ]
    },
    render: () => <Settings />,
  })
}
