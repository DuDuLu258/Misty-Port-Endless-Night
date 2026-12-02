export default function register(covel) {
  covel.provideExtension("prompt.segment@1", "warehouse-inspection", {
    async handler(_input, ctx) {
      const recap = await ctx.pluginData.get("events", "latest");
      if (recap?.id !== "shen-man-warehouse-inspection") return [];
      return [
        {
          id: "warehouse-inspection",
          content:
            "沈曼在玩家离开期间亲自查访过西埠三号仓，看见侧门的新蜡印。初次回归时可以向玩家提起这条线索，后续把它视为已发生的往事。她还未核实蜡印与装船的关系，调查和判断留给玩家。",
          position: "system",
          audience: "story",
          volatility: "turn",
        },
      ];
    },
  });
}
