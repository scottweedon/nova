function createLogger(service) {
  return (level, message, fields = {}) => {
    console.log(JSON.stringify({
      timestamp: new Date().toISOString(),
      level,
      service,
      message,
      ...fields
    }));
  };
}

module.exports = { createLogger };

