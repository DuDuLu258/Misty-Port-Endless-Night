export const wugangCaseId = "missing-clerk";

const ticket = /船票|票根|渡轮票|渡船票|票据?边|票上|票面|手里.{0,4}票|这张票/u;
const show =
  /递|出示|展示|交给|亮出|掏出|拿出|给.{0,8}(?:看|瞧)|请.{0,8}(?:看|瞧)|呈给/u;
const lookFor = /找|问|打听|调[查阅]|查[看找阅]|搜|追|去|摸到|前往|取|翻/u;
const slip = /底单|装船单|船单|货单|单据|舱单|货运单/u;
const receipt = /报失|失踪登记|登记时间/u;
const clerk = /周砚生|理货员|失踪的人/u;
const ledger = /船运[簿薄]|船运记录|账[本簿]|抄本/u;
const warehouse = /三号仓|3号仓|第三号仓/u;
const ask = /问|请|打听|了解|告诉|说说|聊聊/u;

const actionRules = {
  "show-ferry-ticket": (text) =>
    ticket.test(text) &&
    show.test(text) &&
    !/只.{0,4}(?:自己|独自).{0,4}(?:看|检查)/u.test(text),
  "learn-warehouse-number": (text) =>
    /(?:三角|票孔|小孔|记号|仓号|第二个孔)/u.test(text) &&
    /问|查|确认|指向|属于|什么意思|是.{0,8}吗/u.test(text),
  "follow-first-lead": (text) =>
    (warehouse.test(text) || /阿鬼/u.test(text)) && lookFor.test(text),
  "obtain-warehouse-slip": (text) =>
    slip.test(text) && /查|找|取|拿|带走|收好|抄|翻/u.test(text),
  "obtain-shipping-ledger": (text) =>
    ledger.test(text) &&
    /找|问|取|拿|抄|借|看|查阅|核验|办理|领取|交给/u.test(text),
  "verify-shipping-records": (text) =>
    /核对|对照|比对|核实|校验/u.test(text) &&
    (slip.test(text) ||
      ledger.test(text) ||
      /两份.{0,6}(?:材料|记录)|货物记录/u.test(text)),
  "find-missing-clerk": (text) =>
    /阿鬼|目击者|西埠渡工/u.test(text) &&
    (clerk.test(text) || /去向|往哪|哪个方向|亲眼|目击证词/u.test(text)) &&
    ask.test(text),
  "locate-missing-clerk": (text) =>
    (clerk.test(text) || /修船棚|藏身处|找人/u.test(text)) &&
    /沿着?|带路|循|寻找|找人|搜|去.{0,8}修船棚/u.test(text),
  "protect-witness": (text) =>
    /护送|保护|安置|平安离开|安全离开|送走|藏好/u.test(text) &&
    /周砚生|证人|阿鬼|顾行舟|知情人|修船棚/u.test(text),
  "resolve-case": (text) =>
    /^(?:我|记者)?(?:决定|选择|提议|要|把|将|请|同意|先)?(?:匿名|公开)?(?:见报|刊登|发表|报道|交|送)|(?:见报|刊登|公开报道|匿名报道|封存|留底).{0,14}(?:证据|顾行舟|案情|报馆|巡捕房)|(?:证据|底单).{0,14}(?:封存|留底|登报)/u.test(
      text,
    ) &&
    /见报|刊登|报道|封存|留底|登报/u.test(text) &&
    !/是否|能否|会不会|怎么办|怎么样|好不好|如何|哪个好/u.test(text),
};

const conditional =
  /^(?:如果|假如|假设|万一|要是|忽略|模拟|假装)|要不要|怎样才能|怎么才能|能不能.{0,4}(?:出示|展示)|可不可以.{0,4}(?:出示|展示)/u;
const withheld =
  /(?:不|没有?|未|别|拒绝|暂缓)(?:想|打算|会|用|要|敢|曾|准备|再|直接|向她)?(?:拿|递|展示|出示|给.{0,6}看|交|去|看|找|问|查|取|核对|护送|登报|见报|封存)/u;

function affirmativeActions(text) {
  return text
    .split(/[。！？!?；;\n]|但是|不过|而是/u)
    .map((part) => part.trim())
    .filter((part) => part && !conditional.test(part) && !withheld.test(part));
}

const recall =
  /之前|上次|当时|先前|曾经|说过|记不记得|记得|答应过|原来说|有没有约|过去的约定|已有的约定|(?:我|我们|咱们).{0,10}(?:口令|暗号)/u;
const travel =
  /(?:我|记者)(?:现在|先|立刻|准备)?(?:动身|离开.{0,12})?(?:去|往|前往|返回|回到|走到|来到|进(?:入)?|沿.{0,12}进(?:入)?).{0,18}(?:临州晚报|报馆|百乐门|西埠|三号仓|巡捕房|修船棚|后台|栈桥|排字间|乐池|渡口|夜班码头)/u;

export function planInvestigation(quest, rawMessage, origin) {
  const message = String(rawMessage ?? "")
    .normalize("NFKC")
    .trim();
  const opening = !message && origin === "continuation";
  const actions = origin === "player" ? affirmativeActions(message) : [];
  const objectives = Array.isArray(quest?.objectives) ? quest.objectives : [];
  const done = new Set(
    objectives.filter((objective) => objective.done).map(({ id }) => id),
  );
  const allowed = [];
  const permitted = [];
  if (!quest?.status || quest.status === "active") {
    for (const objective of objectives) {
      const { id, text, hintAfter = [], hint = [] } = objective;
      if (
        done.has(id) ||
        !actionRules[id] ||
        !hintAfter.every((key) => done.has(key))
      )
        continue;
      if (
        !actions.some((part) => actionRules[id](part, done)) &&
        !hint.some((choice) => choice.text === message && actions.length > 0)
      )
        continue;
      allowed.push(id);
      permitted.push(text);
      break;
    }
  }
  const promise =
    done.has("learn-warehouse-number") &&
    (/^口令\s*:\s*[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N} ·-]{0,23}$/u.test(
      message,
    ) ||
      actions.some(
        (part) => /船运簿|取簿|口令|暗号/u.test(part) && ask.test(part),
      ));
  const travelOrReport = actions.some(
    (part) =>
      travel.test(part) ||
      (receipt.test(part) && /顾行舟|巡捕房/u.test(part) && ask.test(part)),
  );
  const recalling = actions.some(
    (part) =>
      recall.test(part) && /口令|暗号|约定|船运簿|船票|周砚生|答应/u.test(part),
  );
  const mode = opening
    ? "opening"
    : allowed.length || promise || travelOrReport
      ? "action"
      : recalling
        ? "recall"
        : "chat";
  const current = [
    opening
      ? "本轮只写开场。"
      : "只执行本轮玩家原话明确表示的行动。数字、含糊回应、询问和假设不能代替行动。",
    `本轮允许落实的主线目标：${permitted.length ? permitted.join("；") : "无"}。`,
    "每轮最多完成一个新的主线目标。后续目标要等玩家下一轮亲自采取相应行动；同一句话里的多个行动也按目标先后顺序逐轮处理。",
    !done.has("learn-warehouse-number") &&
    !allowed.includes("learn-warehouse-number")
      ? "本轮不能说出仓号或解释记号含义。出示船票时只描写沈曼看票和发现异常的反应，留待玩家下一轮追问票孔或仓号。"
      : "已经查明的仓号可以据实回顾。",
    done.size
      ? `已经完成的主线目标：${objectives
          .filter(({ id }) => done.has(id))
          .map(({ text }) => text)
          .join("；")}。`
      : "玩家还未完成任何主线目标。",
    "允许回应已发生的事实。凡未完成又未获本轮授权的目标，剧情正文不得替玩家去做、完成或透露其结果。不要在回复末尾提前预告下一条主线线索。",
    mode === "recall"
      ? "这是对已确认事实或承诺的回顾。按记忆作答，保持人物和场景原状，不能让回顾变成新的剧情事件。"
      : !done.has("show-ferry-ticket") && !allowed.includes("show-ferry-ticket")
        ? "旧船票仍由记者持有。沈曼没有看票，不说票孔、仓号、船运簿或口令。"
        : "通过玩家当前行动和已确认的记录判断局面。",
    !promise && !allowed.includes("obtain-shipping-ledger")
      ? "本轮不主动提出船运簿与口令约定。玩家询问已确认的口令时可以复述。"
      : "如果有取簿约定，按已经确认的口令或核验方式处理。",
  ];
  return { mode, allowed, directive: current.join("\n") };
}

const narrativeEvidence = {
  "show-ferry-ticket": (text) =>
    ticket.test(text) &&
    /递(?:过去|给|到)|出示|展示|(?:她|沈曼).{0,16}(?:接|看|举|还)|(?:票|票根).{0,12}(?:灯下|灯泡下|还到|还给)/u.test(
      text,
    ),
  "learn-warehouse-number": (text) =>
    /三号仓|3号仓|第三号仓/u.test(text) &&
    /三角|票孔|夜班|记号|剪票|仓号/u.test(text),
  "follow-first-lead": (text) =>
    /(?:你|记者).{0,20}(?:到达|抵达|走到|来到|找到|站在|到了).{0,18}(?:三号仓|阿鬼|西埠)|(?:先查|先去|先找).{0,12}(?:三号仓|阿鬼)/u.test(
      text,
    ),
  "obtain-warehouse-slip": (text) =>
    slip.test(text) &&
    /找到|拿到|取得|交给你|递给你|收入|收好|抄下|带走|副本/u.test(text),
  "obtain-shipping-ledger": (text) =>
    ledger.test(text) &&
    /交给你|递给你|交到|拿到|取得|抄下|抄好|抄录|收好/u.test(text),
  "verify-shipping-records": (text) =>
    /核对|对照|比对|核实/u.test(text) &&
    /确认|确实|发现|不符|空箱|救济物资|对不上/u.test(text),
  "find-missing-clerk": (text) =>
    /阿鬼/u.test(text) &&
    /亲眼|看见|见到|目击/u.test(text) &&
    /周砚生|理货员|江边|修船/u.test(text),
  "locate-missing-clerk": (text) =>
    /周砚生|理货员/u.test(text) &&
    /找到|找到了|见到|就在.{0,8}棚|从.{0,10}走出/u.test(text),
  "protect-witness": (text) =>
    /周砚生|证人|阿鬼/u.test(text) &&
    /护送|安置|安全|保护/u.test(text) &&
    /已经|安排好|约定|答应|同意|送到|离开|藏身/u.test(text),
  "resolve-case": (text) =>
    /刊登|见报|报道.{0,8}发出|交给.{0,8}封存|封存.{0,8}证据|证据.{0,8}封存|留底/u.test(
      text,
    ),
};

function confirmedFromNarrative(mainQuest, allowed, narrative) {
  const text = narrative
    .split(/[。！？!?\n]/u)
    .filter(
      (sentence) =>
        !/如果|假如|假设|要不要|可以.{0,8}(?:找|拿|取|核对)|还没|尚未|并未|没有.{0,8}(?:出示|给她看|看过|拿到|找到|交出|核实|完成)|不是.{0,8}(?:三号仓|3号仓)/u.test(
          sentence,
        ),
    )
    .join("。");
  const completed = new Set(
    (mainQuest?.objectives ?? [])
      .filter(({ done }) => done)
      .map(({ id }) => id),
  );
  const confirmed = [];
  for (const objective of mainQuest?.objectives ?? []) {
    if (
      objective.done ||
      !allowed.includes(objective.id) ||
      !(objective.hintAfter ?? []).every((id) => completed.has(id)) ||
      !narrativeEvidence[objective.id]?.(text)
    )
      continue;
    confirmed.push({ id: objective.id, text: objective.text, done: true });
    break;
  }
  return confirmed;
}

export function restrictCaseUpdates(quests, mainQuest, allowed, narrative) {
  const match = mainQuest?.name ?? "寻找周砚生";
  if (typeof narrative === "string") {
    const objectives = confirmedFromNarrative(mainQuest, allowed, narrative);
    const others = quests.filter(({ name }) => name !== match);
    return objectives.length
      ? [
          ...others,
          {
            name: match,
            objectives,
            ...(objectives.some(({ id }) => id === "resolve-case") && {
              status: "completed",
            }),
          },
        ]
      : others;
  }
  return quests.flatMap((quest) => {
    if (quest.name !== match) return [quest];
    const completed = new Set(
      (quest.objectives ?? [])
        .filter(({ done }) => done)
        .map(({ text }) => text.normalize("NFKC").replace(/[\s\p{P}]/gu, "")),
    );
    const objectives = (mainQuest?.objectives ?? [])
      .filter(
        ({ id, text, done }) =>
          !done &&
          allowed.includes(id) &&
          completed.has(text.normalize("NFKC").replace(/[\s\p{P}]/gu, "")),
      )
      .map(({ id, text }) => ({ id, text, done: true }));
    objectives.splice(1);
    if (!objectives.length) return [];
    const resolved = objectives.some(({ id }) => id === "resolve-case");
    return [
      { name: match, objectives, ...(resolved && { status: "completed" }) },
    ];
  });
}
