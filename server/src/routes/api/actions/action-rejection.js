class ActionRejectedError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
    this.name = "ActionRejectedError";
  }
  code;
}
export {
  ActionRejectedError
};
