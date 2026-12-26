import type { Context } from "hono";
import { AutojsService } from "../service/autojs.service.js";
import {
  isValidTrustedScriptId,
  TaskScheduleError,
  type TaskMode,
  type TaskPriority,
} from "../service/node-server.service.js";

const autojsService = AutojsService.getInstance();

/**
 * 判断输入值是否为普通 JSON 对象。
 *
 * @param value 待检测的未知值。
 * @returns 普通对象时返回 true。
 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 下发手机端可信脚本任务（支持内置通用脚本与已激活的 ScenarioBundle 场景脚本）。
 * 原始 JavaScript、Shell、kill 与动态监听配置不再受支持。
 *
 * @swagger
 * /api/tasks:
 *   post:
 *     tags: [任务]
 *     summary: 下发已注册的手机可信脚本任务
 *     description: 支持客户端内置通用脚本（如 device.apps.list、device.screen.lock）与环境激活的 ScenarioBundle 场景脚本。preemptRunning 会强制停止同级或更低优先级任务；device.screen.lock 仅接受空 params 对象。
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [scriptId]
 *             dependentRequired:
 *               expectedRunningTaskId: [mode]
 *             not:
 *               required: [mode]
 *               anyOf:
 *                 - required: [priority]
 *                 - required: [preemptRunning]
 *             properties:
 *               scriptId:
 *                 type: string
 *                 example: device.screen.lock
 *               params:
 *                 type: object
 *                 additionalProperties: true
 *               timeout:
 *                 type: integer
 *                 description: 任务总超时秒数
 *               clientId:
 *                 type: string
 *               mode:
 *                 type: string
 *                 enum: [IMMEDIATE, NEXT, QUEUE]
 *                 description: 仅限认证 MQTT 直发，与 priority、preemptRunning 互斥
 *               expectedRunningTaskId:
 *                 type: string
 *                 pattern: '^(idle|[A-Za-z0-9_-]{8,100})$'
 *                 description: 需要同时指定 mode；由手机检查当前运行任务，idle 表示要求空闲
 *               priority:
 *                 type: string
 *                 enum: [LOW, NORMAL, HIGH]
 *                 description: 网络切换默认 HIGH，其余默认 NORMAL
 *               preemptRunning:
 *                 type: boolean
 *                 description: 仅旧协议，默认 false
 *     responses:
 *       200:
 *         description: Broker 已确认异步下发
 *       400:
 *         description: 请求参数错误
 *       401:
 *         description: Bearer Token 缺失或错误
 *       409:
 *         description: 已配置 Node Server，禁止自动降级或绕行
 *
 * @param c Hono 请求上下文。
 * @returns 统一响应信封。
 */
export async function createTask(c: Context) {
  try {
    const body = await c.req.json<{
      scriptId?: string;
      params?: Record<string, unknown>;
      timeout?: number | string;
      clientId?: string;
      mode?: TaskMode;
      expectedRunningTaskId?: string;
      priority?: TaskPriority;
      preemptRunning?: boolean;
    }>().catch(() => null);
    if (!body || !isValidTrustedScriptId(body.scriptId)) {
      return c.json(
        {
          ok: false,
          message:
            "A valid trusted scriptId is required; remote source and shell tasks are disabled",
          data: {},
        },
        400,
      );
    }
    if (body.params !== undefined && !isPlainObject(body.params)) {
      return c.json(
        {
          ok: false,
          message: "params must be a JSON object",
          data: {},
        },
        400,
      );
    }
    const params = body.params ?? {};
    if (
      body.scriptId === "device.screen.lock" &&
      Object.keys(params).length !== 0
    ) {
      return c.json(
        {
          ok: false,
          message: "device.screen.lock accepts only an empty params object",
          data: {},
        },
        400,
      );
    }
    const defaultTimeout = body.scriptId === "device.screen.lock" ? "15" : "120";
    const timeout = Number.parseInt(
      String(body.timeout || defaultTimeout),
      10,
    );
    const task = await autojsService.dispatchTask(
      body.scriptId,
      params,
      timeout,
      body.clientId,
      body.priority,
      body.preemptRunning,
      body.mode,
      body.expectedRunningTaskId,
    );
    return c.json({
      ok: true,
      message: "Trusted task dispatched",
      data: task,
    });
  } catch (error) {
    if (error instanceof TaskScheduleError) {
      return c.json({ ok: false, message: error.message, data: {} }, error.status);
    }
    const message = error instanceof Error ? error.message : String(error);
    console.error("[HTTP] Error creating trusted task:", error);
    return c.json({ ok: false, message, data: {} }, 500);
  }
}
