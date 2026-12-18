import { demo } from "./demo.js";
const teams = [
  [
    "Art direction",
    "Lock the silhouette and color script",
    "Concept artist|Draw the side profile",
    "Color artist|Balance blue and copper",
    "Costume designer|Shorten the jacket collar",
    "Illustrator|Paint the back view",
  ],
  [
    "Facial sculpt",
    "Match expressions to the portrait",
    "Face sculptor|Shape the cheekbones",
    "Eye artist|Align the eyelids",
    "Detail artist|Sculpt the lip creases",
    "Expression artist|Refine the smile",
  ],
  [
    "Body modeling",
    "Finalize the base mesh for rigging",
    "Anatomy artist|Define shoulder muscles",
    "Hand artist|Separate finger joints",
    "Modeler|Adjust the ankle contours",
    "Topology artist|Route elbow edge loops",
  ],
  [
    "Wardrobe",
    "Fit the outfit to the motion poses",
    "Cloth artist|Drape the jacket sleeves",
    "Pattern maker|Cut the trouser panels",
    "Footwear artist|Model the boot soles",
    "Detail artist|Place cuff stitching",
  ],
  [
    "Hair and brows",
    "Build the windswept hair silhouette",
    "Groom artist|Comb the fringe",
    "Hair modeler|Shape the ponytail",
    "Brow artist|Align brow strands",
    "Hair shader artist|Tune strand highlights",
  ],
  [
    "Equipment",
    "Check attachment points and clearance",
    "Prop artist|Model the utility pouch",
    "Metal artist|Bevel the belt buckle",
    "Accessory artist|Fit the wrist display",
    "Hard surface artist|Shape the backpack shell",
  ],
  [
    "Materials",
    "Match surfaces under studio light",
    "Skin artist|Paint cheek undertones",
    "Fabric artist|Weave the jacket normals",
    "Metal artist|Layer buckle scratches",
    "Shader artist|Tune boot roughness",
  ],
  [
    "Rigging",
    "Validate deformation in extreme poses",
    "Skeleton artist|Align the spine joints",
    "Skinning artist|Smooth knee weights",
    "Face rigger|Connect brow controls",
    "Technical artist|Test shoulder constraints",
  ],
  [
    "Animation",
    "Polish the movement test reel",
    "Animator|Block the walk cycle",
    "Pose artist|Stage the hero stance",
    "Motion editor|Remove foot sliding",
    "Cloth animator|Settle the jacket hem",
  ],
  [
    "Integration",
    "Prepare a game-ready character export",
    "UV artist|Pack the accessory UVs",
    "Optimization artist|Reduce distant mesh detail",
    "Lighting artist|Light the turnaround",
    "QA specialist|Check the GLB in engine",
  ],
];
export const xl = {
  ...demo,
  swarm_id: "Kira · XL production",
  request: "Build Kira’s game-ready character, from concept to animated GLB.",
  teams: {},
  tasks: {},
  blackboard: { messages: [] },
};
const model = (i) => "gcm"[i % 3];
const start = Date.now();
teams.forEach(([name, mandate, ...roles], i) => {
  const id = "t" + i;
  const lead = {
    agent_id: id,
    title: name + " Lead",
    resolved_alias: model(i + 1),
    status: "working",
  };
  const specialists = roles.map((row, j) => {
    const [title, objective] = row.split("|"),
      key = id + "_" + j;
    xl.tasks[key] = {
      agent_id: key,
      team_id: id,
      status: ["accepted", "running", "running", "awaiting_review"][
        (j + i) % 4
      ],
      spec: { objective },
      created_at: new Date(start - 600000 + (4 * i + j) * 5000).toISOString(),
      reviews: [],
    };
    return { agent_id: key, title, resolved_alias: model(i + j) };
  });
  xl.teams[id] = { team_id: id, name, mandate, lead, specialists };
});
let step = 0;
export function advance(time = Date.now()) {
  const tasks = Object.values(xl.tasks);
  const states = {
    running: "awaiting_review",
    awaiting_review: "accepted",
    accepted: "running",
  };
  const task = tasks[(step++ * 7) % tasks.length];
  const from = task.status === "running" ? task.agent_id : task.team_id;
  const to = from === task.agent_id ? task.team_id : task.agent_id;
  task.status = states[task.status];
  const label = {
    running: "Next pass",
    awaiting_review: "Ready for review",
    accepted: "Approved",
  }[task.status];
  xl.blackboard.messages.unshift({
    from,
    to,
    body: label + " · " + task.spec.objective,
    timestamp: new Date(time).toISOString(),
  });
  xl.blackboard.messages.splice(50);
}
for (let i = 9; i > 0; i--) advance(start - 5000 * i);
