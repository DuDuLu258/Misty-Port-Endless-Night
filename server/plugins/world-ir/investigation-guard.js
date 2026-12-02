export default async function guard(ctx) {
  if (ctx.inputs?.investigation?.value?.mode !== "chat") return { skip: false };
  return {
    skip: true,
    schemaVersion: 1,
    entities: [],
    relations: [],
    events: [],
    statements: [],
  };
}
