function createLogger(service) {
  return (level, message, fields = {}) => {
    const entry = {
      timestamp: new Date().toISOString(),
      level,
      service,
      message,
      ...fields
    };

    console.log(JSON.stringify(entry));
  };
}

module.exports = { createLogger };

