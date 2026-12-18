export const demo = {
  swarm_id: "Kira · Character design",
  phase: "active",
  request:
    "Create a game-ready character named Kira with a stylized silhouette, textured clothing and a production rig.",
  config: {
    models: {
      g: { provider: "openai", model: "GPT-5" },
      c: { provider: "anthropic", model: "Claude Sonnet 4" },
      m: { provider: "google", model: "Gemini 2.5 Pro" },
    },
  },
  orchestrator: {
    agent_id: "o",
    title: "Orchestrator",
    status: "working",
    resolved_alias: "g",
  },
  teams: {},
  blackboard: { messages: [] },
};
const agent = (agent_id, title, resolved_alias, status = "working") => ({
  agent_id,
  title,
  resolved_alias,
  status,
});
for (const [id, name, model, a, b, mandate] of [
  [
    "art",
    "Art Direction",
    "c",
    agent("concept", "Concept Artist", "m", "done"),
    agent("costume", "Costume Designer", "c"),
    "Establish the silhouette, palette and costume language.",
  ],
  [
    "mesh",
    "Modeling",
    "g",
    agent("body", "Character Sculptor", "g"),
    agent("cloth", "Garment Modeler", "c"),
    "Build the base mesh and fit the costume to the approved proportions.",
  ],
  [
    "look",
    "Look Development",
    "m",
    agent("tex", "Texture Artist", "m"),
    agent("shader", "Shader Artist", "g", "idle"),
    "Develop the materials and check them in neutral lighting.",
  ],
])
  demo.teams[id] = {
    team_id: id,
    name,
    mandate,
    lead: agent(id, name + " Lead", model),
    specialists: [a, b],
  };
export const messages = [
  ["o", "art", "Define the silhouette and palette for Kira."],
  ["o", "mesh", "Start the base mesh using the character brief."],
  ["art", "concept", "Send front and side sketches for review."],
  [
    "concept",
    "art",
    "Turnaround sheets ready. I marked the shoulder and waist lines.",
  ],
  ["art", "mesh", "Approved proportions are ready for the sculpt."],
  ["mesh", "body", "Match the jawline to the updated profile."],
  ["o", "look", "Prepare material studies for the jacket."],
  ["look", "tex", "Build a woven fabric sample in midnight blue."],
  ["art", "costume", "Explore a shorter collar to keep the face visible."],
  ["body", "mesh", "Updated facial proportions. Ready for a silhouette check."],
  ["mesh", "cloth", "Fit the jacket to the new shoulder width."],
  ["tex", "look", "Fabric swatches are ready under neutral light."],
  ["mesh", "o", "Base mesh is ready for the first review."],
  ["o", "art", "Check the silhouette against the original sketches."],
  ["costume", "art", "Short collar variant is ready for comparison."],
  ["look", "o", "Material study complete. Awaiting approval on the fabric."],
  ["o", "mesh", "Refine the jacket folds before the next review."],
];
demo.tasks = {};
for (const [id, objective] of Object.entries({
  concept: "Draw the character turnaround",
  costume: "Explore a shorter jacket collar",
  body: "Match the jawline to the profile",
  cloth: "Fit the jacket to the shoulders",
  tex: "Sample midnight blue fabric",
  shader: "Check the fabric under studio light",
})) {
  const team = Object.values(demo.teams).find((t) =>
    t.specialists.some((a) => a.agent_id === id),
  );
  demo.tasks[id] = {
    agent_id: id,
    team_id: team.team_id,
    spec: { objective },
    status:
      id === "concept" ? "accepted" : id === "shader" ? "queued" : "running",
    created_at: new Date(Date.now() - 120000).toISOString(),
  };
}
