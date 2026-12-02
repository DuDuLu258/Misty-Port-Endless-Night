function pluginWriteIdentity(write) {
  if (write.kind === "plugin-data" || write.kind === "media-index") {
    return `plugin:${write.pluginId}/${write.namespace}:${write.key}`;
  }
  if (write.kind === "lorebook") return `lorebook:${write.id}`;
  if (write.kind === "character") return `characters:${write.key}`;
  return null;
}
function sameSourceDuplicateIdentity(write) {
  const identity = pluginWriteIdentity(write);
  return identity ? `${write.source.id}:${identity}` : null;
}
function writeKey(write) {
  if (write.kind === "plugin-data" || write.kind === "media-index") {
    return `${write.target}:${write.pluginId}:${write.namespace}:${write.key}`;
  }
  if (write.kind === "lorebook") {
    return `${write.target}:::${write.id}`;
  }
  return `${write.target}:::${write.key}`;
}
export {
  pluginWriteIdentity,
  sameSourceDuplicateIdentity,
  writeKey
};
