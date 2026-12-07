import dns from "node:dns";

dns.setServers(["8.8.8.8", "8.8.4.4"]);

import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import { createServer } from "http";
import { Server } from "socket.io";
import mongoose from "mongoose";
import { compileWorkflow } from "./services/workflowCompiler.js";

dotenv.config();

// =====================================================
// CONFIGURATION
// =====================================================

const app = express();
const httpServer = createServer(app);
const PORT = process.env.PORT || 4000;

const TELEMETRY_COLLECTION = "iot_telemetry_ts";
const RULES_COLLECTION = "automation_rules";
const WORKFLOWS_COLLECTION = "automation_workflows";
const EXECUTION_HISTORY_COLLECTION = "workflow_execution_history";

mongoose.set("autoCreate", false);
mongoose.set("autoIndex", false);

app.use(cors({
  origin: "http://localhost:5179",
  methods: ["GET", "POST", "PATCH", "DELETE"],
}));

app.use(express.json({ limit: "2mb" }));

// =====================================================
// SOCKET.IO
// =====================================================

const io = new Server(httpServer, {
  cors: {
    origin: "http://localhost:5179",
    methods: ["GET", "POST"],
  },
});

io.on("connection", (socket) => {
  console.log("Client connected:", socket.id);

  socket.on("disconnect", () => {
    console.log("Client disconnected:", socket.id);
  });
});

// =====================================================
// MONGODB MODELS
// =====================================================

const telemetrySchema = new mongoose.Schema(
  {
    timestamp: { type: Date, required: true },
    metadata: {
      deviceId: { type: String, required: true },
      machineName: { type: String, default: "Turbine" },
    },
    temperature: Number,
    pressure: Number,
    humidity: Number,
    vibration: Number,
    flowRate: Number,
    status: {
      type: String,
      enum: ["Normal", "Warning"],
      default: "Normal",
    },
  },
  {
    versionKey: false,
    collection: TELEMETRY_COLLECTION,
    autoCreate: false,
    autoIndex: false,
  }
);

const Telemetry = mongoose.model(
  "Telemetry",
  telemetrySchema,
  TELEMETRY_COLLECTION
);

const ruleSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
      maxlength: 100,
    },
    sensor: {
      type: String,
      required: true,
      enum: ["Temperature", "Pressure", "Humidity", "Vibration", "Flow Rate"],
    },
    operator: {
      type: String,
      required: true,
      enum: [">", "<", ">=", "<="],
    },
    threshold: {
      type: Number,
      required: true,
      validate: {
        validator: Number.isFinite,
        message: "Threshold must be a finite number.",
      },
    },
    action: {
      type: String,
      required: true,
      enum: [
        "Generate Alert",
        "Monitor Machine",
        "Send Notification",
      ],
    },
    enabled: { type: Boolean, default: true },
  },
  {
    timestamps: true,
    collection: RULES_COLLECTION,
    autoCreate: false,
    autoIndex: false,
  }
);

const AutomationRule = mongoose.model(
  "AutomationRule",
  ruleSchema,
  RULES_COLLECTION
);

const workflowSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
      maxlength: 100,
    },
    nodes: {
      type: [mongoose.Schema.Types.Mixed],
      required: true,
      default: [],
    },
    edges: {
      type: [mongoose.Schema.Types.Mixed],
      required: true,
      default: [],
    },
  },
  {
    timestamps: true,
    collection: WORKFLOWS_COLLECTION,
    autoCreate: false,
    autoIndex: false,
  }
);

const AutomationWorkflow = mongoose.model(
  "AutomationWorkflow",
  workflowSchema,
  WORKFLOWS_COLLECTION
);

// =====================================================
// WORKFLOW EXECUTION HISTORY MODEL
// =====================================================

const executionHistorySchema = new mongoose.Schema(
  {
    workflowId: {
      type: String,
      required: true,
    },
    workflowName: {
      type: String,
      required: true,
    },
    sensor: {
      type: String,
      required: true,
    },
    evaluatedValue: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    action: {
      type: String,
      required: true,
    },
    status: {
      type: String,
      enum: ["Triggered"],
      default: "Triggered",
    },
    triggeredAt: {
      type: Date,
      required: true,
      default: Date.now,
    },
  },
  {
    versionKey: false,
    collection: EXECUTION_HISTORY_COLLECTION,
    autoCreate: false,
    autoIndex: false,
  }
);

const WorkflowExecutionHistory = mongoose.model(
  "WorkflowExecutionHistory",
  executionHistorySchema,
  EXECUTION_HISTORY_COLLECTION
);

// =====================================================
// SERIALIZATION
// =====================================================

function serializeRule(rule) {
  return {
    id: rule._id.toString(),
    name: rule.name,
    sensor: rule.sensor,
    operator: rule.operator,
    threshold: rule.threshold,
    action: rule.action,
    enabled: rule.enabled,
    createdAt: rule.createdAt,
    updatedAt: rule.updatedAt,
  };
}

function serializeWorkflow(workflow) {
  return {
    id: workflow._id.toString(),
    name: workflow.name,
    nodes: workflow.nodes,
    edges: workflow.edges,
    createdAt: workflow.createdAt,
    updatedAt: workflow.updatedAt,
  };
}

function serializeExecutionHistory(record) {
  return {
    id: record._id.toString(),
    workflowId: record.workflowId,
    workflowName: record.workflowName,
    sensor: record.sensor,
    evaluatedValue: record.evaluatedValue,
    action: record.action,
    status: record.status,
    triggeredAt: record.triggeredAt,
  };
}

// =====================================================
// AUTOMATION RULE CACHE
// =====================================================

let enabledRulesCache = [];

async function refreshEnabledRules() {
  enabledRulesCache = await AutomationRule.find({
    enabled: true,
  }).lean();

  console.log(
    `Automation rule cache refreshed: ${enabledRulesCache.length} enabled rule(s).`
  );
}

// =====================================================
// RXJS WORKFLOW RUNTIME
// =====================================================

const activeWorkflowRuntimes = new Map();

function handleWorkflowAction(event) {
  const triggeredAt = event.triggeredAt
    ? new Date(event.triggeredAt)
    : new Date();

  const workflowEvent = {
    ...event,
    workflowId: String(event.workflowId || "unknown"),
    workflowName: event.workflowName || "Unnamed workflow",
    triggeredAt,
  };

  console.log(
    `Workflow triggered: ${workflowEvent.workflowName} | ` +
    `${workflowEvent.sensor}: ${workflowEvent.evaluatedValue}`
  );

  io.emit("workflow:triggered", workflowEvent);

  WorkflowExecutionHistory.create({
    workflowId: workflowEvent.workflowId,
    workflowName: workflowEvent.workflowName,
    sensor: workflowEvent.sensor || "Unknown",
    evaluatedValue: workflowEvent.evaluatedValue ?? null,
    action: workflowEvent.action || "Unknown",
    status: "Triggered",
    triggeredAt,
  }).catch((error) => {
    console.error(
      "Could not save workflow execution history:",
      error
    );
  });

  if (
    workflowEvent.action === "Generate Alert" ||
    workflowEvent.action === "Send Notification"
  ) {
    io.emit("alert:new", {
      id: new mongoose.Types.ObjectId().toString(),
      title: workflowEvent.workflowName,
      message:
        `${workflowEvent.sensor} condition matched. ` +
        `Processed value: ${workflowEvent.evaluatedValue}`,
      severity: "Warning",
      timestamp: triggeredAt,
    });
  }
}

function activateWorkflow(workflow) {
  const workflowId = workflow._id
    ? workflow._id.toString()
    : String(workflow.id);

  const existingRuntime =
    activeWorkflowRuntimes.get(workflowId);

  if (existingRuntime) {
    existingRuntime.stop();
    activeWorkflowRuntimes.delete(workflowId);
  }

  const runtime = compileWorkflow(
    {
      id: workflowId,
      name: workflow.name,
      nodes: workflow.nodes,
      edges: workflow.edges,
    },
    {
      onAction: (event) => handleWorkflowAction({
        ...event,
        workflowId,
        workflowName: event.workflowName || workflow.name,
      }),
    }
  );

  runtime.start();
  activeWorkflowRuntimes.set(workflowId, runtime);

  console.log(`Workflow runtime activated: ${workflow.name}`);
}

async function refreshWorkflowRuntimes() {
  for (const runtime of activeWorkflowRuntimes.values()) {
    runtime.stop();
  }

  activeWorkflowRuntimes.clear();

  const workflows = await AutomationWorkflow.find().lean();

  let activatedCount = 0;

  for (const workflow of workflows) {
    try {
      activateWorkflow(workflow);
      activatedCount++;
    } catch (error) {
      console.error(
        `Could not activate workflow "${workflow.name}":`,
        error.message
      );
    }
  }

  console.log(
    `Workflow runtime ready: ${activatedCount}/${workflows.length} workflow(s) activated.`
  );
}
// =====================================================
// DATABASE COLLECTIONS
// =====================================================

async function ensureCollection(name, options = {}) {
  const db = mongoose.connection.db;

  const existing = await db
    .listCollections({ name })
    .toArray();

  if (existing.length === 0) {
    await db.createCollection(name, options);
    console.log(`MongoDB collection "${name}" created!`);
    return;
  }

  if (
    options.timeseries &&
    !existing[0].options?.timeseries
  ) {
    throw new Error(
      `${name} already exists as a normal collection. Check MongoDB Atlas.`
    );
  }

  console.log(`MongoDB collection "${name}" already exists!`);
}

async function setupDatabaseCollections() {
  await ensureCollection(TELEMETRY_COLLECTION, {
    timeseries: {
      timeField: "timestamp",
      metaField: "metadata",
      granularity: "seconds",
    },
  });

  await ensureCollection(RULES_COLLECTION);
  await ensureCollection(WORKFLOWS_COLLECTION);
  await ensureCollection(EXECUTION_HISTORY_COLLECTION);

  const existingRuleCount =
    await AutomationRule.countDocuments();

  if (existingRuleCount === 0) {
    await AutomationRule.insertMany([
      {
        name: "High Temperature Alert",
        sensor: "Temperature",
        operator: ">",
        threshold: 77,
        action: "Generate Alert",
        enabled: true,
      },
      {
        name: "High Pressure Alert",
        sensor: "Pressure",
        operator: ">",
        threshold: 38,
        action: "Generate Alert",
        enabled: true,
      },
      {
        name: "Machine Monitoring",
        sensor: "Temperature",
        operator: "<",
        threshold: 80,
        action: "Monitor Machine",
        enabled: true,
      },
    ]);

    console.log("Starter automation rules inserted!");
  }
}

// =====================================================
// HEALTH CHECK
// =====================================================

app.get("/api/health", (req, res) => {
  res.json({
    success: true,
    message: "NexusFlow backend is running!",
    database:
      mongoose.connection.readyState === 1
        ? "Connected"
        : "Disconnected",
  });
});

// =====================================================
// AUTOMATION RULE APIs
// =====================================================

app.get("/api/rules", async (req, res) => {
  try {
    const rules = await AutomationRule.find().sort({
      createdAt: 1,
    });

    res.json({
      success: true,
      rules: rules.map(serializeRule),
    });
  } catch (error) {
    console.error("Error fetching rules:", error);

    res.status(500).json({
      success: false,
      message: "Failed to fetch automation rules.",
    });
  }
});

app.post("/api/rules", async (req, res) => {
  try {
    const {
      name,
      sensor,
      operator,
      threshold,
      action,
    } = req.body;

    if (
      !name ||
      !sensor ||
      !operator ||
      threshold === undefined ||
      !action ||
      !Number.isFinite(Number(threshold))
    ) {
      return res.status(400).json({
        success: false,
        message: "Please provide valid rule details.",
      });
    }

    const rule = await AutomationRule.create({
      name,
      sensor,
      operator,
      threshold: Number(threshold),
      action,
      enabled: true,
    });

    await refreshEnabledRules();

    res.status(201).json({
      success: true,
      message: "Automation rule created successfully!",
      rule: serializeRule(rule),
    });
  } catch (error) {
    console.error("Error creating rule:", error);

    res.status(400).json({
      success: false,
      message: error.message || "Failed to create automation rule.",
    });
  }
});

app.patch("/api/rules/:id", async (req, res) => {
  try {
    if (typeof req.body.enabled !== "boolean") {
      return res.status(400).json({
        success: false,
        message: "The enabled field must be true or false.",
      });
    }

    const rule = await AutomationRule.findByIdAndUpdate(
      req.params.id,
      { enabled: req.body.enabled },
      { new: true, runValidators: true }
    );

    if (!rule) {
      return res.status(404).json({
        success: false,
        message: "Rule not found.",
      });
    }

    await refreshEnabledRules();

    res.json({
      success: true,
      message: "Rule updated successfully!",
      rule: serializeRule(rule),
    });
  } catch (error) {
    console.error("Error updating rule:", error);

    res.status(400).json({
      success: false,
      message: "Failed to update rule.",
    });
  }
});

app.delete("/api/rules/:id", async (req, res) => {
  try {
    const rule = await AutomationRule.findByIdAndDelete(
      req.params.id
    );

    if (!rule) {
      return res.status(404).json({
        success: false,
        message: "Rule not found.",
      });
    }

    await refreshEnabledRules();

    res.json({
      success: true,
      message: "Rule deleted successfully!",
    });
  } catch (error) {
    console.error("Error deleting rule:", error);

    res.status(400).json({
      success: false,
      message: "Failed to delete rule.",
    });
  }
});
// =====================================================
// VISUAL WORKFLOW APIs
// =====================================================

app.get("/api/workflows", async (req, res) => {
  try {
    const workflows = await AutomationWorkflow.find()
      .sort({ updatedAt: -1 })
      .lean();

    res.json({
      success: true,
      count: workflows.length,
      workflows: workflows.map(serializeWorkflow),
    });
  } catch (error) {
    console.error("Error fetching workflows:", error);

    res.status(500).json({
      success: false,
      message: "Failed to fetch visual workflows.",
    });
  }
});

app.post("/api/workflows", async (req, res) => {
  try {
    const { name, nodes, edges } = req.body;

    if (
      !name ||
      typeof name !== "string" ||
      !name.trim() ||
      name.trim().length > 100
    ) {
      return res.status(400).json({
        success: false,
        message: "Please provide a valid workflow name.",
      });
    }

    if (
      !Array.isArray(nodes) ||
      nodes.length === 0 ||
      !Array.isArray(edges)
    ) {
      return res.status(400).json({
        success: false,
        message: "Valid workflow nodes and edges are required.",
      });
    }

    compileWorkflow(
      {
        name: name.trim(),
        nodes,
        edges,
      },
      {
        onAction: () => {},
      }
    );

    const workflow = await AutomationWorkflow.create({
      name: name.trim(),
      nodes,
      edges,
    });

    console.log(`Workflow saved: ${workflow.name}`);

    activateWorkflow(workflow);

    res.status(201).json({
      success: true,
      message: "Visual workflow saved successfully!",
      workflow: serializeWorkflow(workflow),
    });
  } catch (error) {
    console.error("Error saving workflow:", error);

    res.status(400).json({
      success: false,
      message: error.message || "Failed to save visual workflow.",
    });
  }
});

app.delete("/api/workflows/:id", async (req, res) => {
  try {
    const workflow = await AutomationWorkflow.findByIdAndDelete(
      req.params.id
    );

    if (!workflow) {
      return res.status(404).json({
        success: false,
        message: "Workflow not found",
      });
    }

    const workflowId = workflow._id.toString();
    const runtime = activeWorkflowRuntimes.get(workflowId);

    if (runtime) {
      runtime.stop();
      activeWorkflowRuntimes.delete(workflowId);
    }

    res.json({
      success: true,
      message: "Workflow deleted successfully!",
    });
  } catch (error) {
    console.error("Error deleting workflow:", error);

    res.status(400).json({
      success: false,
      message: "Failed to delete workflow.",
    });
  }
});

// =====================================================
// WORKFLOW EXECUTION HISTORY API
// =====================================================

app.get("/api/workflow-history", async (req, res) => {
  try {
    const parsedLimit = Number.parseInt(req.query.limit, 10);

    const limit = Math.min(
      Math.max(
        Number.isFinite(parsedLimit) ? parsedLimit : 50,
        1
      ),
      500
    );

    const filter = {};

    if (req.query.workflowId) {
      filter.workflowId = String(req.query.workflowId);
    }

    const history = await WorkflowExecutionHistory.find(filter)
      .sort({ triggeredAt: -1 })
      .limit(limit)
      .lean();

    res.json({
      success: true,
      count: history.length,
      history: history.map(serializeExecutionHistory),
    });
  } catch (error) {
    console.error(
      "Error fetching workflow execution history:",
      error
    );

    res.status(500).json({
      success: false,
      message: "Failed to fetch workflow execution history.",
    });
  }
});

// =====================================================
// RULE EVALUATION
// =====================================================

function evaluateCondition(value, operator, threshold) {
  switch (operator) {
    case ">":
      return value > threshold;
    case "<":
      return value < threshold;
    case ">=":
      return value >= threshold;
    case "<=":
      return value <= threshold;
    default:
      return false;
  }
}

const SENSOR_FIELDS = {
  Temperature: "temperature",
  Pressure: "pressure",
  Humidity: "humidity",
  Vibration: "vibration",
  "Flow Rate": "flowRate",
};

function evaluateAutomationRules(telemetry) {
  const triggeredRules = [];

  for (const rule of enabledRulesCache) {
    const sensorField = SENSOR_FIELDS[rule.sensor];
    const sensorValue = telemetry[sensorField];

    if (!Number.isFinite(sensorValue)) {
      continue;
    }

    const matched = evaluateCondition(
      sensorValue,
      rule.operator,
      rule.threshold
    );

    if (!matched) {
      continue;
    }

    const triggeredRule = serializeRule(rule);
    triggeredRules.push(triggeredRule);

    io.emit("rule:triggered", {
      rule: triggeredRule,
      telemetry: {
        temperature: telemetry.temperature,
        pressure: telemetry.pressure,
        humidity: telemetry.humidity,
        vibration: telemetry.vibration,
        flowRate: telemetry.flowRate,
        timestamp: telemetry.timestamp,
      },
    });

    console.log(`Rule triggered: ${rule.name}`);

    if (
      rule.action === "Generate Alert" ||
      rule.action === "Send Notification"
    ) {
      io.emit("alert:new", {
        id: new mongoose.Types.ObjectId().toString(),
        title: rule.name,
        message:
          `${rule.sensor} ${rule.operator} ${rule.threshold}. ` +
          `Current value: ${sensorValue}`,
        severity: "Warning",
        timestamp: new Date(),
      });
    }
  }

  return triggeredRules;
}
// ============================================
// TELEMETRY PROCESSING
// ============================================

function prepareTelemetry(body) {
  const sensorFields = [
    "temperature",
    "pressure",
    "humidity",
    "vibration",
    "flowRate",
  ];

  const hasSensorValue = sensorFields.some(
    (field) => body[field] !== undefined && body[field] !== null
  );

  if (!hasSensorValue) {
    throw new Error("At least one sensor value is required");
  }

  const telemetry = {
    timestamp: body.timestamp ? new Date(body.timestamp) : new Date(),
    metadata: {
      deviceId: body.deviceId || "TURBINE-001",
      machineName: body.machineName || "Turbine",
    },
    status: "Normal",
  };

  for (const field of sensorFields) {
    if (body[field] !== undefined && body[field] !== null) {
      const value = Number(body[field]);

      if (!Number.isFinite(value)) {
        throw new Error(`${field} must be a valid number`);
      }

      telemetry[field] = value;
    }
  }

  if (Number.isNaN(telemetry.timestamp.getTime())) {
    throw new Error("Invalid timestamp");
  }

  return telemetry;
}

function processTelemetryRulesAndWorkflows(telemetry) {
  const triggeredRules = evaluateAutomationRules(telemetry);

  for (const [workflowId, runtime] of activeWorkflowRuntimes.entries()) {
    try {
      runtime.execute(telemetry);
    } catch (error) {
      console.error(
        `Workflow execution failed (${workflowId}):`,
        error.message
      );
    }
  }

  const hasAlert = triggeredRules.some(
    (rule) =>
      rule.action === "Generate Alert" ||
      rule.action === "Send Notification"
  );

  if (hasAlert) {
    telemetry.status = "Warning";
  }

  return triggeredRules;
}

function serializeTelemetry(document) {
  return {
    id: document._id.toString(),
    timestamp: document.timestamp,
    deviceId: document.metadata?.deviceId,
    machineName: document.metadata?.machineName,
    temperature: document.temperature,
    pressure: document.pressure,
    humidity: document.humidity,
    vibration: document.vibration,
    flowRate: document.flowRate,
    status: document.status,
  };
}

// ============================================
// TELEMETRY APIs
// ============================================

// POST: Add one telemetry record
app.post("/api/telemetry", async (req, res) => {
  try {
    const telemetry = prepareTelemetry(req.body);

    const triggeredRules =
      processTelemetryRulesAndWorkflows(telemetry);

    const savedTelemetry = await Telemetry.create(telemetry);

    const result = serializeTelemetry(savedTelemetry);

    io.emit("telemetry:new", result);

    res.status(201).json({
      success: true,
      message: "Telemetry saved successfully",
      telemetry: result,
      triggeredRules,
    });
  } catch (error) {
    console.error("Telemetry error:", error.message);

    res.status(400).json({
      success: false,
      message: error.message,
    });
  }
});

// POST: Add multiple telemetry records
app.post("/api/telemetry/bulk", async (req, res) => {
  try {
    if (!Array.isArray(req.body) || req.body.length === 0) {
      return res.status(400).json({
        success: false,
        message: "Request body must be a non-empty array",
      });
    }

    if (req.body.length > 500) {
      return res.status(400).json({
        success: false,
        message: "Maximum 500 telemetry records allowed per request",
      });
    }

    const telemetryRecords = req.body.map(prepareTelemetry);
    const allTriggeredRules = [];

    for (const telemetry of telemetryRecords) {
      const triggeredRules =
        processTelemetryRulesAndWorkflows(telemetry);

      allTriggeredRules.push(...triggeredRules);
    }

    const savedRecords = await Telemetry.insertMany(telemetryRecords);

    const results = savedRecords.map(serializeTelemetry);

    results.forEach((record) => {
      io.emit("telemetry:new", record);
    });

    res.status(201).json({
      success: true,
      message: "Bulk telemetry saved successfully",
      count: results.length,
      telemetry: results,
      triggeredRules: allTriggeredRules,
    });
  } catch (error) {
    console.error("Bulk telemetry error:", error.message);

    res.status(400).json({
      success: false,
      message: error.message,
    });
  }
});

// GET: Retrieve recent telemetry
app.get("/api/telemetry", async (req, res) => {
  try {
    const requestedLimit = Number(req.query.limit) || 50;
    const limit = Math.min(Math.max(requestedLimit, 1), 500);

    const records = await Telemetry.find()
      .sort({ timestamp: -1 })
      .limit(limit)
      .lean();

    res.json({
      success: true,
      count: records.length,
      telemetry: records.map(serializeTelemetry),
    });
  } catch (error) {
    console.error("Fetch telemetry error:", error.message);

    res.status(500).json({
      success: false,
      message: "Failed to retrieve telemetry",
    });
  }
});

// ============================================
// SERVER STARTUP
// ============================================

async function startServer() {
  try {
    if (!process.env.MONGODB_URI) {
      throw new Error("MONGODB_URI is missing from the .env file");
    }

    await mongoose.connect(process.env.MONGODB_URI);

    console.log("MongoDB connected successfully");

    await setupDatabaseCollections();

    await refreshEnabledRules();

    await refreshWorkflowRuntimes();

    httpServer.listen(PORT, () => {
      console.log(`NexusFlow backend running on port ${PORT}`);
      console.log(`Health check: http://127.0.0.1:${PORT}/api/health`);
    });
  } catch (error) {
    console.error("Failed to start NexusFlow server:", error);
    process.exit(1);
  }
}

startServer();