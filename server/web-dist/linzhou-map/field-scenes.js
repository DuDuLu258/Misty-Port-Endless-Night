/**
 * 场景描述符（schema v2）。
 *
 * ## 现有字段（2.5D 渲染器使用）
 * - `spawn`       出生点 `[x, y]`（底图像素坐标）
 * - `floor`       可行走多边形
 * - `obstacles`   障碍多边形
 * - `foreground`  前景遮挡（用于人物走到家具后）
 * - `people`      常驻立绘 `{ at, style, requires? }`
 * - `points`      互动点 `{ id, label, action, at, person?, requires? }`
 *
 * ## 为 3D 探索地图预留的字段（当前不生效，渲染器实现后启用）
 * ```js
 * view: {
 *   kind: "world3d",                 // 视图类型；不写 = "field2d"
 *   model: "scenes/backstage.glb",   // 相对本目录的模型路径
 *   navmesh: "scenes/backstage.navmesh.json", // 可选：可行走网格
 *   spawn: [x, y, z],                // 3D 出生点
 *   camera: { distance, yaw, pitch },// 可选：初始机位
 *   anchors: { "shen": [x, y, z] },  // 互动点 id → 世界坐标
 *   assetRoot: "assets3d/backstage/",// 可选：贴图/材质根目录
 *   scale: 1,                        // 可选：模型缩放
 * }
 * ```
 * 描述符由 `views/contract.js` 的 `validateSceneDescriptor()` 校验；
 * 3D 场景可以省略 2D 的 `floor`，改用 `view.navmesh` + `view.spawn`。
 *
 * 注意：`points` 的语义（id / label / action / requires / person）是**渲染器
 * 无关**的——2D 视图按 `at` 定位，3D 视图按 `view.anchors[point.id]` 定位，
 * 两者提交的是同一条行动文本，服务端的意图判定完全一致。
 */

/** 当前描述符结构版本，供内容工具与 3D 渲染器判断兼容性。 */
export const sceneDescriptorSchemaVersion = 2;

export const fieldScenes = {
  backstage: {
    spawn: [1330, 725],
    floor: [
      [116, 721],
      [287, 682],
      [525, 653],
      [578, 581],
      [737, 557],
      [898, 510],
      [1021, 476],
      [1202, 531],
      [1328, 614],
      [1519, 652],
      [1538, 940],
      [100, 940],
    ],
    obstacles: [
      [
        [338, 593],
        [497, 575],
        [536, 623],
        [484, 669],
        [344, 668],
      ],
      [
        [704, 525],
        [810, 522],
        [829, 561],
        [711, 582],
      ],
    ],
    foreground: [
      {
        depth: 668,
        outline: [
          [357, 446],
          [466, 432],
          [507, 466],
          [531, 518],
          [520, 571],
          [491, 593],
          [493, 655],
          [478, 666],
          [470, 609],
          [400, 631],
          [392, 666],
          [382, 665],
          [383, 612],
          [341, 588],
          [335, 545],
        ],
      },
    ],
    people: [{ at: [650, 630], style: "singer" }],
    points: [
      { id: "shen", at: [650, 630], label: "沈曼", action: "和沈曼交谈" },
      { id: "mirror", at: [574, 688], label: "化妆台", action: "查看化妆台" },
      { id: "exit", at: [1413, 679], label: "侧门", action: "打开临州地图" },
    ],
  },
  warehouse: {
    spawn: [1450, 855],
    floor: [
      [379, 866],
      [660, 786],
      [886, 716],
      [987, 697],
      [1045, 677],
      [1166, 662],
      [1242, 689],
      [1261, 724],
      [1347, 761],
      [1450, 766],
      [1508, 822],
      [1434, 936],
      [365, 940],
    ],
    obstacles: [
      [
        [1109, 603],
        [1191, 597],
        [1230, 633],
        [1218, 692],
        [1116, 687],
        [1070, 650],
      ],
      [
        [1254, 667],
        [1351, 648],
        [1372, 709],
        [1294, 731],
      ],
    ],
    foreground: [
      {
        depth: 720,
        outline: [
          [1256, 547],
          [1301, 533],
          [1348, 550],
          [1350, 592],
          [1370, 608],
          [1370, 686],
          [1328, 715],
          [1285, 703],
          [1254, 675],
        ],
      },
    ],
    people: [],
    points: [
      {
        id: "ledger",
        at: [1148, 713],
        label: "登记桌",
        action: "检查装船底单",
      },
      { id: "crates", at: [1330, 761], label: "货箱", action: "检查货箱" },
      { id: "door", at: [936, 739], label: "仓门", action: "查看仓门" },
    ],
  },
  editorial: {
    spawn: [1365, 832],
    floor: [
      [105, 587],
      [486, 568],
      [576, 510],
      [810, 490],
      [1113, 519],
      [1505, 552],
      [1524, 948],
      [110, 948],
    ],
    obstacles: [],
    foreground: [],
    people: [],
    points: [
      {
        id: "editor-desk",
        at: [398, 590],
        label: "值夜编辑桌",
        action: "查阅短笺抄件",
      },
      {
        id: "press-room",
        at: [918, 529],
        label: "排字间",
        action: "查看排字间",
      },
      {
        id: "exit",
        at: [1466, 571],
        label: "报馆出口",
        action: "打开临州地图",
      },
    ],
  },
  "dance-floor": {
    spawn: [1370, 825],
    floor: [
      [75, 527],
      [498, 512],
      [604, 470],
      [944, 472],
      [1357, 498],
      [1510, 524],
      [1526, 948],
      [95, 948],
    ],
    obstacles: [],
    foreground: [],
    people: [],
    points: [
      { id: "bandstand", at: [499, 550], label: "乐池", action: "查看乐池" },
      {
        id: "backstage-door",
        at: [1470, 559],
        label: "后台通道",
        action: "前往百乐门后台",
      },
      {
        id: "exit",
        at: [1444, 770],
        label: "舞厅出口",
        action: "打开临州地图",
      },
    ],
  },
  ferry: {
    spawn: [1320, 865],
    floor: [
      [108, 580],
      [394, 489],
      [654, 468],
      [1155, 452],
      [1394, 474],
      [1537, 502],
      [1535, 945],
      [108, 945],
    ],
    obstacles: [],
    foreground: [],
    people: [{ at: [830, 540], style: "boatman" }],
    points: [
      {
        id: "boatman",
        at: [830, 540],
        label: "阿鬼",
        action: "与阿鬼交谈",
        person: true,
      },
      { id: "river-view", at: [1027, 520], label: "栈桥", action: "观察江边" },
      {
        id: "exit",
        at: [1479, 552],
        label: "渡口出口",
        action: "打开临州地图",
      },
    ],
  },
  "police-desk": {
    spawn: [1340, 854],
    floor: [
      [172, 528],
      [684, 519],
      [726, 459],
      [1023, 454],
      [1053, 481],
      [1340, 482],
      [1482, 550],
      [1515, 942],
      [145, 942],
    ],
    obstacles: [],
    foreground: [],
    people: [{ at: [744, 544], style: "inspector" }],
    points: [
      {
        id: "inspector",
        at: [744, 544],
        label: "顾行舟",
        action: "与顾行舟交谈",
        person: true,
      },
      {
        id: "police-log",
        at: [516, 552],
        label: "报失登记",
        action: "查看报失登记",
      },
      {
        id: "exit",
        at: [1440, 579],
        label: "巡捕房门口",
        action: "打开临州地图",
      },
    ],
  },
  "repair-shed": {
    spawn: [1355, 845],
    floor: [
      [126, 557],
      [412, 515],
      [547, 489],
      [762, 465],
      [1107, 457],
      [1342, 503],
      [1514, 564],
      [1524, 942],
      [115, 942],
    ],
    obstacles: [],
    foreground: [],
    people: [
      { at: [713, 551], style: "clerk", requires: "locate-missing-clerk" },
    ],
    points: [
      {
        id: "clerk",
        at: [713, 551],
        label: "周砚生",
        action: "与周砚生交谈",
        person: true,
        requires: "locate-missing-clerk",
      },
      {
        id: "clerk-search",
        at: [475, 540],
        label: "修船台",
        action: "沿证词查找周砚生",
      },
      { id: "skiff", at: [1045, 514], label: "旧船", action: "查看修船棚" },
      { id: "exit", at: [1456, 596], label: "棚门", action: "打开临州地图" },
    ],
  },
};
