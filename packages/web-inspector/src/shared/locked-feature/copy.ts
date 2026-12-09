export type LockedFeatureOutlineItem = Readonly<{
  icon: string;
  title: string;
  description: string;
}>;

export const THREADS_LOCKED_VIDEO_URL =
  "https://www.loom.com/embed/79817778d29e490c97225127d2f17b3a?hide_owner=true&hide_share=true&hide_title=true&hideEmbedTopBar=true&hide_speed=true";

export const LEARNING_LOCKED_VIDEO_URL =
  "https://www.loom.com/embed/2978fbfe42324e509057ac5fd46b7a70?hide_owner=true&hide_share=true&hide_title=true&hideEmbedTopBar=true&hide_speed=true";

export const THREADS_LOCKED_COPY = {
  heading:
    "Production-grade chat threads without the complexity. Self hostable.",
  description:
    "Chat threads that go beyond text with generative UI and multimodal inputs, built to replay missed events and stay in sync across tabs, sessions, and devices.",
} as const;

export const THREADS_LOCKED_FEATURE_OUTLINE = [
  {
    icon: "MessagesSquare",
    title: "The whole conversation comes back",
    description:
      "Rich Threads restores the complete interaction, not just a transcript. Messages, tool calls, shared state, generated interfaces, and supported files return together when a user reopens the thread.",
  },
  {
    icon: "LayoutGrid",
    title: "Generated UI stays in the thread",
    description:
      "Cards, charts, A2UI surfaces, MCP Apps, and tool renderers remain part of the conversation. The demo above shows a generated spending chart returning after a reload.",
  },
  {
    icon: "RefreshCw",
    title: "Return without starting over",
    description:
      "Users can move across sessions and devices while thread lists stay synchronized across open tabs. Rich Threads replays missed events and reconnects to work already in progress.",
  },
  {
    icon: "Server",
    title: "Infrastructure you do not have to rebuild",
    description:
      "CopilotKit handles durable event storage, replay, synchronization, lifecycle APIs, and thread locks on one portable AG-UI history model. Use CopilotKit Cloud or deploy Intelligence in your own Kubernetes environment.",
  },
] as const satisfies ReadonlyArray<LockedFeatureOutlineItem>;

// Describes Automatic Learning itself. User Memory (facts, recall by meaning)
// is a separate feature and does not belong on this screen.
export const LEARNING_LOCKED_FEATURE_OUTLINE = [
  {
    icon: "Lightbulb",
    title: "Insights backed by evidence",
    description:
      "Automatic Learning reads Rich Threads and finds patterns. Each Insight links to the messages that back it.",
  },
  {
    icon: "FileText",
    title: "Skills you review",
    description:
      "Automatic Learning turns an Insight into a Skill candidate. A person reviews each candidate before it is published.",
  },
  {
    icon: "Wand2",
    title: "Published Skills keep working",
    description:
      "Skills you already published keep reaching your agent, also when Automatic Learning is not offered.",
  },
  {
    icon: "Eye",
    title: "Full visibility",
    description:
      "Inspect each Insight and Skill, and trace it back to the Threads that shaped it.",
  },
] as const satisfies ReadonlyArray<LockedFeatureOutlineItem>;
