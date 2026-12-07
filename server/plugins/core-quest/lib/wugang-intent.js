import {
  buildSceneGate,
  matchPlaceScene,
  placeScenes,
  sceneAccess,
  sceneById,
} from "./wugang-places.js";

export const wugangCaseId = "missing-clerk";

// ── 玩家意图词表 ────────────────────────────────────────────────────
// P0：在原表基础上补齐同义表述。原表过窄，导致"放到 / 摆在 / 剪痕"这类
// 完全自然的说法不被识别，掉进 chat 分支后得到模板复读。
const ticket = /船票|票根|渡轮票|渡船票|票据?边|票上|票面|手里.{0,4}票|这张票/u;
const show =
  /递|出示|展示|交给|亮出|掏出|拿出|放到|摆在|搁在|呈给|举到|推给|塞给|给.{0,8}(?:看|瞧)|请.{0,8}(?:看|瞧)|呈给/u;
const lookFor = /找|问|打听|调[查阅]|查[看找阅]|搜|追|去|摸到|前往|取|翻/u;
const slip = /底单|装船单|船单|货单|单据|舱单|货运单/u;
const receipt = /报失|失踪登记|登记时间/u;
const clerk = /周砚生|理货员|失踪的人/u;
const ledger = /船运[簿薄]|船运记录|账[本簿]|抄本/u;
const warehouse = /三号仓|3号仓|第三号仓/u;
const ask = /问|请|打听|了解|告诉|说说|聊聊|解释|讲讲/u;
// 票边记号的各种自然说法："三角孔/剪痕/剪口/缺口/第二个孔"
// 注意不要收单字"孔"——"面孔"会误命中。
const markWord =
  /三角|票孔|小孔|穿孔|孔洞|票边|剪痕|剪口|剪刀口|缺口|记号|仓号|第二个孔/u;

const actionRules = {
  "show-ferry-ticket": (text) =>
    ticket.test(text) &&
    show.test(text) &&
    !/只.{0,4}(?:自己|独自).{0,4}(?:看|检查)/u.test(text),
  "learn-warehouse-number": (text) =>
    markWord.test(text) &&
    /问|查|确认|指向|属于|什么意思|是.{0,8}吗|解释|讲讲|弄清/u.test(text),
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
const travelVerb =
  /动身|前往|出发|赶到|走到|来到|进入|返回|回到|抵达|到达|去往|往.{0,6}去/u;
const travelQuestion =
  /该不该|要不要|是否|能不能|可不可以|去.{0,8}(?:吗|么|呢)|[？?]\s*$/u;

/**
 * 把场景信息解析成地点 id。
 * 优先用 `scene.id`（新记录是 placeId）；老存档只有哈希 id，按显示名反查。
 *
 * @param {{ id?: string, name?: string } | null | undefined} scene
 * @returns {string}
 */
function resolveSceneId(scene, places) {
  const rawId = typeof scene?.id === "string" ? scene.id : "";
  if (rawId && sceneById(rawId, places)) return rawId;
  const byName = matchPlaceScene(
    typeof scene?.name === "string" ? scene.name : "",
    places,
  );
  return byName?.id ?? rawId;
}

/** 前端地图提交的结构化标记：`【前往:warehouse】…` */
const travelMarker = /【前往[:：]\s*([\p{L}\p{N}_-]+)\s*】/u;

/**
 * 解析本轮的移动意图。
 * 结构化标记优先（由地图按钮生成，确定性）；自由输入再用「动词 + 已知地名」兜底。
 *
 * @param {string} message
 * @param {ReadonlySet<string>} done
 * @returns {{ target: string, name: string, allowed: boolean, reason: string } | null}
 */
function detectTravel(message, done, places) {
  const marked = travelMarker.exec(message);
  if (marked) {
    const scene = sceneById(marked[1], places);
    if (!scene)
      return {
        target: marked[1],
        name: marked[1],
        allowed: false,
        reason: "地图上没有这个地点。",
      };
    const access = sceneAccess(scene, done);
    return {
      target: scene.id,
      name: scene.name,
      allowed: access.allowed,
      reason: access.reason,
    };
  }
  // 自由输入：问句、假设不当作出发
  if (travelQuestion.test(message)) return null;
  if (!travelVerb.test(message)) return null;
  const scene = matchPlaceScene(message, places);
  if (!scene) return null;
  const access = sceneAccess(scene, done);
  return {
    target: scene.id,
    name: scene.name,
    allowed: access.allowed,
    reason: access.reason,
  };
}

/**
 * 已披露话题台账（S2）。
 *
 * 系统原本只知道"任务做到第几步"，不知道"沈曼已经解释过三角孔了"。于是玩家
 * 第二次问同一件事时，模型只能把同一段解释再讲一遍。
 *
 * 这里用**确定性关键词表**从最近几轮助手正文里认出"已经讲过的话题"，写进本轮
 * directive，让叙事模型只在"不重复"的前提下回答。不额外花模型调用；话题表属于
 * 内容配置，跟着剧情改这里即可。
 */
const disclosureTopics = [
  {
    id: "ticket",
    label: "旧船票与票边的记号",
    pattern: /船票|票根|三角孔|剪痕|剪口|票边|票上/u,
  },
  { id: "clerk", label: "周砚生其人", pattern: /周砚生|理货员/u },
  { id: "witness", label: "阿鬼与目击经过", pattern: /阿鬼|目击|亲眼/u },
  {
    id: "ledger",
    label: "船运簿与装船底单",
    pattern: /船运[簿薄]|装船单|底单|舱单/u,
  },
  { id: "police", label: "报失登记", pattern: /报失|巡捕房|顾行舟/u },
];

/**
 * 从最近的助手正文里汇总"已经披露过的话题"。
 *
 * @param {readonly unknown[]} history 最近几轮助手正文（字符串数组）
 * @returns {Array<{ id: string, label: string, times: number }>}
 */
export function summarizeDisclosed(history) {
  const texts = (Array.isArray(history) ? history : [])
    .filter((item) => typeof item === "string" && item.trim())
    .slice(-8);
  if (!texts.length) return [];
  const counts = new Map();
  for (const text of texts) {
    for (const topic of disclosureTopics) {
      if (topic.pattern.test(text))
        counts.set(topic.id, (counts.get(topic.id) ?? 0) + 1);
    }
  }
  return disclosureTopics
    .filter((topic) => (counts.get(topic.id) ?? 0) >= 1)
    .map((topic) => ({
      id: topic.id,
      label: topic.label,
      times: counts.get(topic.id),
    }));
}

/**
 * 计算本回合的意图、授权目标与场景闸门。
 *
 * 关键规则（P0）：
 *  - 移动回合 `allowed` 恒为空 —— 「抵达」不再顺带完成主线目标；
 *  - 不可达的移动判成 `travel-blocked`，叙事只写受阻，场景不切换；
 *  - chat 回合追加反重复条款，消灭"同一段话逐字复读"。
 *
 * S2：`history` 传入最近几轮助手正文时，会把"已披露话题"写进 directive，
 * 让重复追问只能得到新细节/态度/条件，而不是把旧解释再念一遍。
 *
 * @param {any} quest
 * @param {unknown} rawMessage
 * @param {string | undefined} origin
 * @param {readonly unknown[]} [history]
 * @param {{ id?: string, name?: string } | null} [scene] 当前场景（scene-context@1）
 */
export function planInvestigation(quest, rawMessage, origin, history, scene, places) {
  // `places` 来自建存档时导入的世界数据（core-quest/places）；旧存档没有这份
  // 数据时为 null，下面所有函数都会回退到 wugang-places.js 里的同名常量。
  const message = String(rawMessage ?? "")
    .normalize("NFKC")
    .trim();
  const opening = !message && origin === "continuation";
  const actions = origin === "player" ? affirmativeActions(message) : [];
  const objectives = Array.isArray(quest?.objectives) ? quest.objectives : [];
  const done = new Set(
    objectives.filter((objective) => objective.done).map(({ id }) => id),
  );

  const travel = origin === "player" ? detectTravel(message, done, places) : null;

  const allowed = [];
  const permitted = [];
  // 移动回合不授权任何主线目标：先到一个地方，下一步才开始做事。
  if (!travel && (!quest?.status || quest.status === "active")) {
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
    !travel &&
    done.has("learn-warehouse-number") &&
    (/^口令\s*:\s*[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N} ·-]{0,23}$/u.test(
      message,
    ) ||
      actions.some(
        (part) => /船运簿|取簿|口令|暗号/u.test(part) && ask.test(part),
      ));
  const travelOrReport =
    !travel &&
    actions.some(
      (part) =>
        /前往|动身|出发|去|往|走到|来到|进入|返回|回到|赶到/u.test(part) ||
        (receipt.test(part) && /顾行舟|巡捕房/u.test(part) && ask.test(part)),
    );
  const recalling = actions.some(
    (part) =>
      recall.test(part) && /口令|暗号|约定|船运簿|船票|周砚生|答应/u.test(part),
  );

  const mode = opening
    ? "opening"
    : travel
      ? travel.allowed
        ? "travel"
        : "travel-blocked"
      : allowed.length || promise || travelOrReport
        ? "action"
        : recalling
          ? "recall"
          : "chat";

  // 已披露台账只在交谈/回顾回合施加：动作回合本来就要引入新内容。
  const disclosed =
    mode === "chat" || mode === "recall" ? summarizeDisclosed(history) : [];

  // 引导整改：把**下一步确实可执行**的动作参考句交给选项生成器。
  //
  // 注意 `allowed` 是"本轮这句话已经匹配到的目标"，而 guide 生成的是**下一轮**
  // 的快捷选项，所以它需要的是"当前解锁、还没完成的目标"——凡是前置已达成、
  // 尚未完成的目标都算。`quests.yaml` 的 `hint` 文本本来就是精确可触发的
  // （玩家原样发送即可命中对应目标），最适合做选项底稿。
  //
  // 场景过滤：hint 可以标 `scene: warehouse` 这类地点 id。玩家已经在那个地点时，
  // "去某地找某人"的提示会误导（"阿鬼就在你旁边，为什么还让我去码头"），
  // 因此标注了其它场景的提示直接丢弃。未标注场景的提示视为通用，始终保留。
  //
  // 老存档的 `stage/current` 没有 `placeId`，`id` 是地点文本的哈希（`loc-…`）；
  // 这时按场景显示名反查地点 id，保证过滤对既有存档也生效。
  const sceneId = resolveSceneId(scene, places);
  const availableHints = objectives
    .filter(
      ({ id, done: finished, hintAfter = [] }) =>
        !finished && hintAfter.every((key) => done.has(key)),
    )
    .flatMap(({ id, hint = [] }) =>
      (Array.isArray(hint) ? hint : [])
        .filter((choice) => typeof choice?.text === "string")
        .filter((choice) => {
          const tag = typeof choice?.scene === "string" ? choice.scene : "";
          if (!tag || !sceneId) return true;
          return tag === sceneId;
        })
        .map(({ text }) => ({ objectiveId: id, text })),
    )
    .slice(0, 4);

  const current = [
    opening
      ? "本轮只写开场。"
      : "只执行本轮玩家原话明确表示的行动。数字、含糊回应、询问和假设不能代替行动。",
    travel
      ? travel.allowed
        ? `本轮玩家前往${travel.name}。只写途中与抵达：路上的环境、抵达时看到和听到的东西、在场人物的反应。不得披露该地点的任何线索，不得完成任何主线目标，不得替玩家触碰、检查或收起现场物品。抵达本身不推进案情，调查留到下一轮由玩家亲自动手。`
        : `本轮玩家想前往${travel.name}，但尚不可达：${travel.reason}只写玩家受阻、被拦下或自己打消念头的经过；不得切换场景，不得替玩家决定改去别处，也不得披露该地点的任何情报。`
      : `本轮允许落实的主线目标：${permitted.length ? permitted.join("；") : "无"}。`,
    travel
      ? "移动回合不完成任何主线目标。"
      : "每轮最多完成一个新的主线目标。后续目标要等玩家下一轮亲自采取相应行动；同一句话里的多个行动也按目标先后顺序逐轮处理。",
    // 场景名是枚举，不是自由文本：给出清单，模型才不会自造"沿江仓房区"这类
    // 地图上没有的地点（那样会让舞台没有对应场景、地图读不出位置）。
    `切换场景时只能使用以下地点名之一：${placeScenes
      .map((scene) => scene.name)
      .join("、")}。地点未变时不要发场景切换；不要给地点加自造的修饰名。`,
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
    // 反重复条款：只在普通交谈/回顾时施加，动作回合本就会引入新内容。
    mode === "chat"
      ? "本轮是同一场景里的交谈。不得复述前面几轮已经说过的解释、事实或句式；玩家重复追问同一件事时，只能给出新的细节、态度或情绪变化、交换条件，或明确指出这件事已经说过并把选择交回玩家。没有新内容可说时用一两句收住，允许冷场、沉默或转开话题。"
      : mode === "recall"
        ? "这是对已确认事实或承诺的回顾。按记忆作答，保持人物和场景原状，不能让回顾变成新的剧情事件。同样不得把前面说过的解释再逐字复述一遍。"
        : !done.has("show-ferry-ticket") && !allowed.includes("show-ferry-ticket")
          ? "旧船票仍由记者持有。沈曼没有看票，不说票孔、仓号、船运簿或口令。"
          : "通过玩家当前行动和已确认的记录判断局面。",
    !promise && !allowed.includes("obtain-shipping-ledger")
      ? "本轮不主动提出船运簿与口令约定。玩家询问已确认的口令时可以复述。"
      : "如果有取簿约定，按已经确认的口令或核验方式处理。",
    ...(disclosed.length
      ? [
          `此前已经讲给玩家听过的话题：${disclosed
            .map(({ label, times }) => `${label}（${times} 轮提到过）`)
            .join("；")}。玩家再次问起这些话题时，不要重复原来的解释，只能补充新的细节、表现态度或情绪的变化、提出交换条件，或者直接说明这件事已经说过并把选择交回玩家。`,
        ]
      : []),
  ];

  return {
    mode,
    allowed,
    directive: current.join("\n"),
    sceneGate: buildSceneGate(done, places),
    availableHints,
    ...(travel && { travel }),
  };
}

// ── 叙事正文侧的完成证据（保持不变，供 restrictCaseUpdates 使用）──────

const narrativeEvidence = {
  // 正文里只写"票"是常态（"她把票接过去""把票举到灯下"），不能只认"船票/票根"。
  // 后面那串动作词负责兜住语义：必须有人接过/看过/举起/还回这张票。
  "show-ferry-ticket": (text) =>
    /票/u.test(text) &&
    /递(?:过去|给|到)|出示|展示|把票|(?:她|沈曼).{0,16}(?:接|看|举|还)|(?:票|票根).{0,12}(?:灯下|灯泡下|还到|还给)/u.test(
      text,
    ),
  "learn-warehouse-number": (text) =>
    /三号仓|3号仓|第三号仓/u.test(text) &&
    /三角|票孔|夜班|记号|剪票|仓号/u.test(text),
  "follow-first-lead": (text) =>
    /(?:你|记者).{0,20}(?:到达|抵达|走到|来到|找到|站在|到了).{0,18}(?:三号仓|阿鬼|西埠)|(?:先查|先去|先找|先问).{0,12}(?:三号仓|阿鬼)|(?:你|记者).{0,16}(?:向|找|请|和|跟).{0,8}(?:阿鬼|三号仓).{0,24}(?:询问|追问|打听|调查|查找|查阅)|(?:你|记者).{0,20}(?:询问|追问|打听|调查|查找|查阅).{0,16}(?:阿鬼|三号仓)/u.test(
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

// 弱证据：玩家这句话已经命中了目标的行动规则（`allowed`），但正文可能没有
// 出现那些"标准措辞"——玩家已经在现场时，叙事不会再写"你到达了三号仓"。
// 只要求正文提到了这个目标的核心名词、且没有被否定句过滤掉，就认为玩家
// 确实做成了这件事。否则目标会永久卡死（真实案例：玩家站在三号仓里，
// 但 `follow-first-lead` 因为正文没有"到达"字样而永远不完成）。
const narrativeWeakEvidence = {
  "learn-warehouse-number": (text) =>
    /三号仓|记号|三角|票孔|夜班/u.test(text),
  "follow-first-lead": (text) => /三号仓|西埠|阿鬼/u.test(text),
  "obtain-warehouse-slip": (text) => /底单|装船单|单据|副本|抄/u.test(text),
  "obtain-shipping-ledger": (text) => /船运[簿薄]|抄本|账[本簿]|抄/u.test(text),
  "find-missing-clerk": (text) =>
    /阿鬼/u.test(text) && /周砚生|目击|亲眼|看见|去向|方向/u.test(text),
  "locate-missing-clerk": (text) =>
    /周砚生/u.test(text) && /找到|见|棚|带路|藏/u.test(text),
  "verify-shipping-records": (text) =>
    /核对|对照|不符|空箱|救济|货物/u.test(text),
  "protect-witness": (text) => /护送|安置|保护|安全|离开/u.test(text),
  "resolve-case": (text) => /见报|刊登|封存|留底|报道/u.test(text),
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
      !(objective.hintAfter ?? []).every((id) => completed.has(id))
    )
      continue;
    const strong = narrativeEvidence[objective.id]?.(text) === true;
    const weak = !strong && narrativeWeakEvidence[objective.id]?.(text) === true;
    if (!strong && !weak) continue;
    confirmed.push({
      id: objective.id,
      text: objective.text,
      done: true,
      ...(weak ? { evidence: "weak" } : {}),
    });
    break;
  }
  return confirmed;
}

export function restrictCaseUpdates(quests, mainQuest, allowed, narrative) {
  const match = mainQuest?.name ?? "寻找周砚生";
  if (typeof narrative === "string") {
    const objectives = confirmedFromNarrative(mainQuest, allowed, narrative);
    if (!objectives.length) return [];
    // S3：本作只有这一条主线。抽取模型上报的其它任务一律丢弃，避免任务日志里
    // 凭空出现"支线"（整改前 `others` 会原样落库）。
    return [
      {
        name: match,
        objectives,
        ...(objectives.some(({ id }) => id === "resolve-case") && {
          status: "completed",
        }),
      },
    ];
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
