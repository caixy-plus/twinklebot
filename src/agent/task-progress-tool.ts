export const TASK_LIST_TOOL = {
  type: "function",
  name: "update_task_list",
  description: "For substantial multi-step work, publish a task checklist with a short live label for each step. Keep IDs stable and send the full list when a step starts, completes or becomes blocked. Use at most one in_progress step. Report actual progress only. Batch updates with the related tools when possible. Use the user's language and skip the checklist for simple requests. When resuming an interrupted task with an existing checklist, keep its step IDs and completed items, and continue from the next unfinished step.",
  parameters: {
    type: "object",
    properties: {
      steps: {
        type: "array",
        description: "Two to eight short steps.",
        items: {
          type: "object",
          properties: {
            id: { type: "string", description: "Stable short ID using letters, digits, hyphens or underscores." },
            title: { type: "string", description: "Task title, up to 48 characters." },
            activeForm: { type: "string", description: "Live action phrase, ideally 4–6 Chinese characters or one to three short words. Maximum 24 characters. Omit generic filler and sensitive data." },
            status: { type: "string", enum: ["pending", "in_progress", "completed", "blocked"] },
          },
          required: ["id", "title", "activeForm", "status"],
        },
      },
    },
    required: ["steps"],
  },
};
