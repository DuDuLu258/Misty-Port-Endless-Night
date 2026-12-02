import { availablePlaces, matchLocation } from "./places.js";
import { fieldScenes } from "./field-scenes.js";
import {
  registerSceneView,
  sceneDescriptorOf,
  sceneViewKindFor,
  selectSceneView,
} from "./views/contract.js";
import { createField2dView } from "./views/field2d.js";
import { createPlaceholderView } from "./views/placeholder.js";

// 场景视图注册表。将来加 3D 探索地图时，在这里多注册一个 `world3d` 即可，
// 其余代码（状态轮询、工具栏、地点表、行动提交）都不需要改。
registerSceneView("field2d", createField2dView);
registerSceneView("placeholder", createPlaceholderView);

const id = (name) => '[data-testid="' + name + '"]';
const artUrl = (name) => new URL(name, import.meta.url).href;
const sceneState = {
  session: "",
  location: "",
  completed: new Set(),
  objectives: [],
};
let stage;
let toolbar;
let objectiveEl;
let field;
let fieldId;
let detailDialog;
let map;
let paper;
let ticket;
let comparison;
let dialogSequence = 0;
let activePlace;
let reading = false;
let renderedMapKey;
let pendingDestination;

function button(label, action) {
  const control = document.createElement("button");
  control.type = "button";
  control.textContent = label;
  control.addEventListener("click", action);
  return control;
}

function dialog(title) {
  const element = document.createElement("dialog");
  element.className = "wg-map-dialog";
  const header = document.createElement("header");
  const heading = document.createElement("h2");
  heading.textContent = title;
  heading.id = "wg-dialog-title-" + ++dialogSequence;
  element.setAttribute("aria-labelledby", heading.id);
  const close = button("关闭", () => element.close());
  header.append(heading, close);
  element.append(header);
  document.body.append(element);
  return element;
}

function updateNotice(message) {
  if (toolbar) toolbar.querySelector("output").textContent = message;
}

// 引导整改：把「当前目标」常驻在舞台左上角，让玩家随时知道这一阶段要做什么。
// 数据来自 core-quest 的任务目标（map.js 本来就在轮询它）。
function updateObjective() {
  if (!objectiveEl) return;
  const text = sceneState.objectives.length
    ? sceneState.objectives.every((item) => item.done)
      ? "当前目标 · 本阶段已完成"
      : "当前目标 · " +
        (sceneState.objectives.find((item) => !item.done)?.text ?? "")
    : "";
  objectiveEl.textContent = text;
  objectiveEl.hidden = !text;
}

const howToPlay = [
  "在下方对话栏直接写你想做的事。例如「把旧船票递给沈曼」「问她票边的三角孔是什么意思」——用平常话说清楚要做什么、对谁做即可。",
  "点「临州地图」可以前往地点。锁着的地点显示为「？？？」，要先在对话里查到线索才能去。",
  "抵达一个地方不会自动推进剧情。到了之后要点场景里的热点，或者直接在对话栏里开始调查。",
  "左上角会显示「当前目标」。真的卡住时，系统会给出可以直接点的提示。",
];

function openHelp() {
  detailDialog?.close();
  detailDialog?.remove();
  detailDialog = dialog("怎么玩");
  const body = document.createElement("div");
  body.className = "wg-locations";
  const intro = document.createElement("p");
  intro.textContent = "《雾港·长夜》是对话驱动的调查游戏：你说什么，就发生什么。";
  const list = document.createElement("ul");
  list.style.cssText =
    "margin:0.5rem 0 0.2rem 1.1rem;padding:0;display:grid;gap:0.5rem;line-height:1.75;";
  for (const line of howToPlay) {
    const item = document.createElement("li");
    item.textContent = line;
    list.append(item);
  }
  body.append(intro, list);
  detailDialog.append(body);
  detailDialog.showModal();
}

async function submitAction(text) {
  const input = stage?.querySelector(id("stage-decision-input"));
  if (!input || input.disabled) {
    updateNotice("请先读完当前对白或等本回合结束，再从地图操作。");
    return false;
  }
  if (input.value.trim()) {
    updateNotice("输入框里还有草稿，请先发送或清空。");
    return false;
  }
  const setter = Object.getOwnPropertyDescriptor(
    HTMLTextAreaElement.prototype,
    "value",
  ).set;
  setter.call(input, text);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await new Promise((resolve) => requestAnimationFrame(resolve));
  const send = input.nextElementSibling;
  if (
    input.value !== text ||
    !(send instanceof HTMLButtonElement) ||
    send.disabled
  ) {
    updateNotice("请在原来的对话栏中发送这项行动。");
    return false;
  }
  send.click();
  return true;
}

function sceneAction(scene) {
  // P0：不再把"是否抵达"交给叙事模型裁量。
  // 旧文案是「…请交代我是否抵达，只有真正到达时才切换当前场景。」——既把
  // 决定权让了出去，又因为含"是否"被意图系统判成问句。现在只声明出发意图，
  // 抵达由服务端 sceneGate 与 resolver 决定，是问句以外的纯行动陈述。
  return "我现在动身前往" + scene.name + "。";
}

function paintMap() {
  if (!map?.open) return;
  const current = matchLocation(sceneState.location);
  const places = availablePlaces(sceneState.completed, sceneState.location);
  if (!activePlace || !places.some((place) => place.id === activePlace.id)) {
    activePlace =
      places.find((place) => place.scenes.includes(current)) ?? places[0];
  }
  const renderKey = [
    sceneState.session,
    sceneState.location,
    activePlace.id,
    ...sceneState.completed,
  ].join("|");
  if (renderKey === renderedMapKey) return;
  renderedMapKey = renderKey;
  const city = map.querySelector(".wg-city");
  const locations = map.querySelector(".wg-locations");
  city.querySelectorAll("button").forEach((control) => control.remove());
  for (const place of places) {
    const control = button(place.name, () => {
      activePlace = place;
      paintMap();
      map.querySelector("[aria-pressed=true]")?.focus();
    });
    control.className = "wg-pin";
    control.style.left = place.x + "%";
    control.style.top = place.y + "%";
    control.setAttribute("aria-pressed", String(place === activePlace));
    if (place.scenes.includes(current))
      control.setAttribute("aria-current", "location");
    city.append(control);
  }
  const heading = document.createElement("h3");
  heading.textContent = activePlace.name;
  locations.replaceChildren(heading);
  for (const scene of activePlace.scenes) {
    const here = current?.id === scene.id;
    const permitted =
      !scene.requires || sceneState.completed.has(scene.requires);
    const control = button(
      // P0：未解锁的地点不再显示名字——旧文案「西埠三号仓 · 待发现」等于
      // 把目标直接告诉玩家，玩家照着打字就能绕过按钮的 disabled。
      (permitted ? scene.name : "？？？") +
        (here ? " · 当前" : permitted ? " →" : " · 待发现"),
      async () => {
        if (control.disabled) return;
        control.disabled = true;
        if (await submitAction(sceneAction(scene))) {
          pendingDestination = scene.id;
          updateNotice("已前往" + scene.name + "，等待确认抵达。");
        }
        map.close();
      },
    );
    control.disabled = here || !permitted;
    locations.append(control);
  }
  const position = document.createElement("output");
  position.textContent =
    "当前位置 · " + (sceneState.location || "等待剧情确认");
  locations.append(position);
}

function openMap() {
  if (!map) {
    map = dialog("临州地图");
    const city = document.createElement("div");
    city.className = "wg-city";
    const image = document.createElement("img");
    image.src = artUrl("linzhou-schematic.svg");
    image.alt = "临州沿江街巷示意";
    city.append(image);
    const locations = document.createElement("div");
    locations.className = "wg-locations";
    map.append(city, locations);
  }
  renderedMapKey = undefined;
  map.showModal();
  paintMap();
  map.querySelector("[aria-pressed=true]")?.focus();
}

function describeField(title, copy, actions = []) {
  detailDialog?.close();
  detailDialog?.remove();
  detailDialog = dialog(title);
  const body = document.createElement("div");
  body.className = "wg-locations";
  const paragraph = document.createElement("p");
  paragraph.textContent = copy;
  body.append(paragraph, ...actions);
  detailDialog.append(body);
  detailDialog.showModal();
}

function focusDialogue() {
  detailDialog.close();
  const input = stage?.querySelector(id("stage-decision-input"));
  if (input && !input.disabled) input.focus();
  else updateNotice("点一下右侧对白继续，再输入你想问的话。");
}

function chooseFieldAction(label, text) {
  return button(label, async () => {
    detailDialog.close();
    await submitAction(text);
  });
}

const sceneDetails = {
  "editor-desk": [
    "编辑桌",
    "周砚生留给临州晚报的短笺抄件，可以在这里再核对一遍。",
  ],
  "press-room": [
    "排字间",
    "铅字装在分格木匣里，值夜编辑还在等可以发排的新闻。",
  ],
  bandstand: ["乐池", "乐队的谱架还立在台上，台侧帘子通往后台。"],
  "river-view": [
    "栈桥",
    "栈桥往江里伸出去。想确认周砚生往哪边走，可以去问目击者阿鬼。",
  ],
  "police-log": [
    "报失登记",
    "顾行舟接过西埠的报失材料。可以向他核对登记时间，再对照手里的单据。",
  ],
  skiff: [
    "旧船",
    "木船靠在工棚里。这里离西埠有一段距离，先留意阿鬼提过的方向。",
  ],
};

function fieldAction(action) {
  if (Object.hasOwn(sceneDetails, action)) {
    describeField(...sceneDetails[action]);
    return;
  }
  switch (action) {
    case "shen":
      describeField("沈曼", "她转过身，看向你手里的票根。", [
        button("查看旧船票", () => {
          detailDialog.close();
          openTicket();
        }),
        button("自由交谈", focusDialogue),
      ]);
      break;
    case "mirror":
      describeField("化妆台", "台灯照在镜前，侧门的冷风吹得幕布微微晃动。");
      break;
    case "inspector": {
      const actions = [
        button("自由交谈", focusDialogue),
        chooseFieldAction(
          "询问西埠报失登记",
          "我向顾行舟出示周砚生的短笺抄件，请他核对西埠的报失登记时间。",
        ),
      ];
      if (
        sceneState.completed.has("obtain-warehouse-slip") &&
        sceneState.completed.has("obtain-shipping-ledger")
      ) {
        actions.push(
          button("核对两份船运记录", () => {
            detailDialog.close();
            openComparison();
          }),
        );
      }
      describeField("顾行舟", "探长在案边合上登记簿，等你开口。", actions);
      break;
    }
    case "boatman":
      describeField("阿鬼", "阿鬼站在渡口，压低了声音。", [
        button("自由交谈", focusDialogue),
        chooseFieldAction(
          "询问周砚生的去向",
          "我在西埠渡口问阿鬼，他最后一次见到周砚生是什么时候、往哪个方向走。",
        ),
      ]);
      break;
    case "clerk":
      describeField(
        "周砚生",
        "你已经找到周砚生。接下来可以向他核实船运记录，或商量怎样离开这里。",
        [
          button("自由交谈", focusDialogue),
          chooseFieldAction(
            "商量护送安排",
            "我询问周砚生怎样才能平安离开修船棚，并和他商量具体的护送安排。",
          ),
        ],
      );
      break;
    case "clerk-search":
      if (!sceneState.completed.has("find-missing-clerk")) {
        describeField(
          "修船台",
          "工具靠在工作台边。你还需要能指向这里的目击线索。",
        );
        break;
      }
      describeField("修船台", "沿阿鬼指过的方向，可以在棚内继续找人。", [
        chooseFieldAction(
          "沿证词找周砚生",
          "我按照阿鬼的目击证词，在江边修船棚里寻找周砚生，确认是否找到他。",
        ),
      ]);
      break;
    case "backstage-door":
      describeField("后台通道", "这条通道通往百乐门后台。", [
        chooseFieldAction("前往百乐门后台", "我沿后台通道进入百乐门后台。"),
      ]);
      break;
    case "exit":
      openMap();
      break;
    case "ledger":
      openPaper();
      break;
    case "crates":
      describeField(
        "码头货箱",
        "货箱堆在仓门一侧。箱体和底单需要分别查验，不能仅凭外观看出装了什么。",
      );
      break;
    case "door":
      describeField(
        "三号仓仓门",
        "门扇半开。门边暖灯下摆着一张登记桌，底单就在那里。",
      );
      break;
  }
}

function openComparison() {
  if (comparison) comparison.remove();
  comparison = dialog("核对船运记录");
  const documents = document.createElement("div");
  documents.className = "wg-comparison";
  const pairs = [
    ["日期", "同一夜", "同一夜"],
    ["仓位", "西埠三号仓", "西埠三号仓"],
    ["货物", "救济物资", "空箱"],
  ];
  const notice = document.createElement("output");
  const confirm = button("提交给顾行舟核对", async () => {
    confirm.disabled = true;
    if (
      await submitAction(
        "我把原船运簿与三号仓的装船底单并排核对，发现同一批货的货物栏分别记了救济物资和空箱。我带着两份材料找顾行舟，请他核对货物记录。",
      )
    ) {
      updateNotice("已把比对结果交给剧情处理。");
    }
    comparison.close();
  });
  confirm.disabled = true;
  for (const [label, ledger, slip] of pairs) {
    const field = button(label, () => {
      notice.textContent =
        label === "货物"
          ? "货物栏对不上。记下这处矛盾。"
          : "两份记录在这一栏写法一致。";
      confirm.disabled = label !== "货物";
    });
    const a = document.createElement("span");
    const b = document.createElement("span");
    a.textContent = ledger;
    b.textContent = slip;
    documents.append(field, a, b);
  }
  const titles = document.createElement("p");
  titles.className = "wg-compare-labels";
  titles.textContent = "按列查看：项目 · 船运簿 · 装船底单";
  comparison.append(titles, documents, notice, confirm);
  comparison.showModal();
}

function openPaper() {
  if (!paper) {
    paper = dialog("三号仓 · 登记桌");
    const documentView = document.createElement("div");
    documentView.className = "wg-paper";
    const title = document.createElement("h3");
    title.textContent = "装船底单";
    const clue = document.createElement("p");
    clue.textContent = "登记桌留有装船底单。可以收下副本，之后再与船运簿核对。";
    const take = button("尝试收取副本", async () => {
      take.disabled = true;
      if (
        await submitAction(
          "我查看三号仓登记桌上的装船底单，收好可以带走核对的副本。",
        )
      ) {
        updateNotice("已提交取证行动，等待任务日志确认。");
      }
      take.disabled = false;
      paper.close();
    });
    take.dataset.takeSlip = "";
    const compare = button("与船运簿并排核对", () => {
      paper.close();
      openComparison();
    });
    compare.dataset.compareSlip = "";
    documentView.append(title, clue, take, compare);
    paper.append(documentView);
  }
  const hasSlip = sceneState.completed.has("obtain-warehouse-slip");
  paper.querySelector("[data-take-slip]").hidden = hasSlip;
  paper.querySelector("[data-compare-slip]").hidden =
    !hasSlip || !sceneState.completed.has("obtain-shipping-ledger");
  paper.showModal();
}

function openTicket() {
  if (!ticket) {
    ticket = dialog("周砚生寄来的旧船票");
    const slip = document.createElement("div");
    slip.className = "wg-paper wg-ticket";
    const title = document.createElement("h3");
    title.textContent = "临州渡轮 · 旧票根";
    const detail = document.createElement("p");
    detail.textContent = "点一下票边的剪孔，选出你想让沈曼看的记号。";
    const cuts = document.createElement("div");
    cuts.className = "wg-ticket-cuts";
    const round = button("圆孔", () => {
      detail.textContent = "这是常见的圆孔。票角还有一道不一样的剪痕。";
      show.disabled = true;
    });
    const triangle = button("三角孔", () => {
      detail.textContent = "你找到了不寻常的三角孔。可以指给沈曼看。";
      show.disabled = false;
    });
    const show = button("把船票给沈曼看", async () => {
      show.disabled = true;
      if (
        await submitAction(
          "我把周砚生寄来的旧船票交给沈曼，请她看一眼票边的小三角孔。",
        )
      ) {
        updateNotice("已出示旧船票，等待沈曼回应。");
      }
      show.disabled = false;
      ticket.close();
    });
    show.disabled = true;
    round.setAttribute("aria-label", "圆孔");
    triangle.setAttribute("aria-label", "三角孔");
    cuts.append(round, triangle);
    slip.append(title, detail, cuts, show);
    ticket.append(slip);
  }
  ticket.showModal();
}

function paintStage() {
  if (!stage || !toolbar) return;
  const current = matchLocation(sceneState.location);
  if (current?.id !== fieldId) {
    for (const panel of [detailDialog, paper, ticket, comparison]) {
      if (panel?.open) panel.close();
    }
    field?.destroy();
    fieldId = current?.id;
    // 通过视图契约挂载场景：描述符声明什么 kind，就用哪个渲染器。
    // 未声明的场景走默认 field2d；未知 kind 降级到 placeholder，不白屏。
    const descriptor = current ? sceneDescriptorOf(fieldScenes, current.id) : null;
    const factory = current ? selectSceneView(sceneViewKindFor(descriptor)) : null;
    field = factory
      ? factory({
          host: stage,
          sceneId: current.id,
          descriptor,
          assetUrl: current.art ? artUrl(current.art) : null,
          options: {
            name: current.name,
            onAction: fieldAction,
            isComplete: (goal) => sceneState.completed.has(goal),
            actions: { openMap, focusDialogue },
          },
        })
      : null;
  }
  if (pendingDestination && current?.id === pendingDestination) {
    pendingDestination = undefined;
    updateNotice("已抵达" + current.name + "。");
  }
  updateObjective();
  paintMap();
}

async function readPlugin(session, path) {
  const response = await fetch(
    "/api/sessions/" + encodeURIComponent(session) + "/plugin-data/" + path,
    { cache: "no-store" },
  );
  if (response.status === 404) return null;
  if (!response.ok) throw new Error("读取场景状态失败");
  return (await response.json()).value;
}

async function refresh() {
  mount();
  if (reading || !sceneState.session || !stage || document.hidden) return;
  reading = true;
  const session = sceneState.session;
  try {
    const [state, quest] = await Promise.all([
      readPlugin(session, "scene-stage/stage/current"),
      readPlugin(session, "core-quest/quests/missing-clerk"),
    ]);
    if (sceneState.session !== session) return;
    sceneState.location = typeof state?.name === "string" ? state.name : "";
    sceneState.objectives = Array.isArray(quest?.objectives)
      ? quest.objectives
          .filter((item) => item && typeof item.text === "string")
          .map((item) => ({ id: item.id, text: item.text, done: item.done === true }))
      : [];
    sceneState.completed = new Set(
      sceneState.objectives.filter((item) => item.done).map((item) => item.id),
    );
    paintStage();
  } catch {
    // A refresh failure leaves the last confirmed location visible.
  } finally {
    reading = false;
  }
}

function mount() {
  const url = new URL(location.href);
  const session =
    url.pathname === "/session" ? (url.searchParams.get("sid") ?? "") : "";
  const nextStage = session.startsWith("wugang-changye-")
    ? document.querySelector(id("stage-view"))
    : null;
  if (session !== sceneState.session) {
    field?.destroy();
    field = undefined;
    fieldId = undefined;
    sceneState.session = session;
    sceneState.location = "";
    sceneState.completed = new Set();
    sceneState.objectives = [];
    activePlace = undefined;
    pendingDestination = undefined;
    updateNotice("");
    if (map?.open) map.close();
    if (paper?.open) paper.close();
    if (ticket?.open) ticket.close();
    if (comparison?.open) comparison.close();
    if (detailDialog?.open) detailDialog.close();
  }
  if (nextStage === stage) return;
  const oldNotice = toolbar?.querySelector("output")?.textContent;
  toolbar?.remove();
  field?.destroy();
  field = undefined;
  fieldId = undefined;

  stage = nextStage;
  if (!stage) return;
  toolbar = document.createElement("div");
  toolbar.className = "wg-map-tools";
  const notice = document.createElement("output");
  notice.textContent =
    oldNotice || "在下方对话栏直接写下你想做的事；点「玩法」看操作说明。";
  objectiveEl = document.createElement("span");
  objectiveEl.className = "wg-objective";
  objectiveEl.hidden = true;
  toolbar.append(
    button("临州地图", openMap),
    button("玩法", openHelp),
    objectiveEl,
    notice,
  );
  stage.append(toolbar);
  paintStage();
  queueMicrotask(refresh);
}

const observer = new MutationObserver(mount);
observer.observe(document.querySelector("#root"), {
  childList: true,
  subtree: true,
});
setInterval(refresh, 1800);
document.addEventListener("visibilitychange", refresh);
refresh();
