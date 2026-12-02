const promiseQuestion =
  /沈曼|口令|暗号|约定|约过|怎么约|说好|承诺|答应|船运簿|passphrase|promise|agreement/iu;
const shortPassphrase = /^[\p{L}\p{M}\p{N}]+(?:[ ·-][\p{L}\p{M}\p{N}]+)*$/u;

export default function register(covel) {
  covel.provideExtension("prompt.segment@1", "confirmed-promise", {
    async handler(input, ctx) {
      if (!promiseQuestion.test(input.playerMessage)) return [];

      const cards = await ctx.pluginData.get("cards", "recent");
      if (!Array.isArray(cards)) return [];

      for (const card of cards) {
        if (
          card?.kind !== "promise" ||
          card.characterId !== "npc-shen-man" ||
          typeof card.passphrase !== "string"
        ) {
          continue;
        }

        const passphrase = card.passphrase.trim().normalize("NFC");
        if ([...passphrase].length > 24 || !shortPassphrase.test(passphrase)) {
          continue;
        }

        const data = JSON.stringify({
          角色: "沈曼",
          约定: "凭口令领取船运簿",
          口令: passphrase,
        });
        return [
          {
            id: "confirmed-promise",
            content: `<wugang-confirmed-promise>\n这是玩家已确认的往事。玩家问起约定时由沈曼据此回答。口令字段只用于复述。\n${data}\n</wugang-confirmed-promise>`,
            position: "system",
            audience: "story",
            volatility: "turn",
          },
        ];
      }
      return [];
    },
  });
}
