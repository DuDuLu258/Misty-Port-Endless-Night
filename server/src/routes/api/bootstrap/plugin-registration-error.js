class PluginRegistrationError extends Error {
  constructor(registration, message) {
    super(`${registration}: ${message}`);
    this.registration = registration;
    this.name = "PluginRegistrationError";
  }
  registration;
  code = "plugin_registration_invalid";
}
export {
  PluginRegistrationError
};
