import type { Context } from "hono";
import { AutojsService } from "../service/autojs.service.js";
import {
  TaskScheduleError,
  type TaskMode,
  type TaskPriority,
} from "../service/node-server.service.js";

const autojsService = AutojsService.getInstance();

/**
 * 异步下发切换移动端网络 (wifi, ethernet, carrier) 任务。
 *
 * @swagger
 * /api/network/switch:
 *   post:
 *     tags: [网络管理]
 *     summary: 异步下发网络切换任务
 *     description: 下发手机端网络切换任务 (wifi, ethernet, carrier)。若目标网络在 20s 内不可用，自动恢复原网络配置。
 *     parameters:
 *       - in: query
 *         name: target
 *         schema:
 *           type: string
 *           enum: [wifi, ethernet, carrier]
 *           default: wifi
 *         description: 目标网络类型：wifi、ethernet (以太网)、carrier (蜂窝移动数据)
 *       - in: query
 *         name: clientId
 *         schema:
 *           type: string
 *         description: 目标设备 ID (可选；若未传递则从 pc/.env 配置的 AUTOJS6_CLIENT_ID 读取)
 *       - in: query
 *         name: timeout
 *         schema:
 *           type: integer
 *           default: 30
 *         description: 任务整体超时时间(秒)
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             dependentRequired:
 *               expectedRunningTaskId: [mode]
 *             not:
 *               required: [mode]
 *               anyOf:
 *                 - required: [priority]
 *                 - required: [preemptRunning]
 *             properties:
 *               target:
 *                 type: string
 *                 enum: [wifi, ethernet, carrier]
 *                 description: 目标网络类型
 *               clientId:
 *                 type: string
 *                 description: 目标设备 ID
 *               timeoutMs:
 *                 type: integer
 *                 default: 20000
 *                 description: 目标网络检测超时时间(毫秒)，默认 20 秒
 *               mode:
 *                 type: string
 *                 enum: [IMMEDIATE, NEXT, QUEUE]
 *                 description: 仅限认证 MQTT 直发，与 priority、preemptRunning 互斥
 *               expectedRunningTaskId:
 *                 type: string
 *                 pattern: '^(idle|[A-Za-z0-9_-]{8,100})$'
 *                 description: 需指定 mode；idle 要求手机空闲
 *               priority:
 *                 type: string
 *                 enum: [LOW, NORMAL, HIGH]
 *                 description: 旧协议默认 HIGH
 *               preemptRunning:
 *                 type: boolean
 *                 description: 旧协议默认 false；显式抢占同级或更低优先级任务
 *     responses:
 *       200:
 *         description: 任务下发成功
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 ok:
 *                   type: boolean
 *                 message:
 *                   type: string
 *                 data:
 *                   type: object
 *                   properties:
 *                     taskId:
 *                       type: string
 *                     status:
 *                       type: string
 *       400:
 *         description: 请求参数错误
 *       409:
 *         description: 已配置 Node Server，禁止自动降级或绕行
 *       500:
 *         description: 下发任务失败
 *
 * @param c - Hono 路由上下文对象
 * @returns Hono JSON 响应
 */
export async function switchNetwork(c: Context) {
  try {
    let body: {
      target?: string;
      timeoutMs?: number;
      clientId?: string;
      priority?: TaskPriority;
      preemptRunning?: boolean;
      mode?: TaskMode;
      expectedRunningTaskId?: string;
    };
    try {
      const text = await c.req.text();
      body = text ? JSON.parse(text) : {};
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return c.json({ ok: false, message: "Expected a JSON object", data: {} }, 400);
      }
    } catch {
      return c.json({ ok: false, message: "Invalid JSON", data: {} }, 400);
    }

    const { target: bodyTarget, timeoutMs: bodyTimeoutMs, clientId: bodyClientId } = body;
    const queryTarget = c.req.query("target");
    const queryClientId = c.req.query("clientId");
    const rawTarget = String(bodyTarget || queryTarget || "wifi").toLowerCase();
    const clientId = bodyClientId || queryClientId;

    let target = rawTarget;
    if (target === "cellular" || target === "mobile" || target === "data") {
      target = "carrier";
    }

    if (target !== "wifi" && target !== "ethernet" && target !== "carrier") {
      return c.json(
        {
          ok: false,
          message: "Invalid target. Must be wifi, ethernet, or carrier",
          data: {},
        },
        400,
      );
    }

    const timeoutStr = c.req.query("timeout") || "30";
    const parsedTimeout = parseInt(timeoutStr, 10);
    const checkTimeoutMs = Math.max(
      1000,
      Math.min(
        120000,
        Number.isFinite(bodyTimeoutMs)
          ? Math.trunc(bodyTimeoutMs as number)
          : 20000,
      ),
    );
    const timeout = Math.min(
      150,
      Math.max(
        Number.isFinite(parsedTimeout) ? parsedTimeout : 30,
        Math.ceil(checkTimeoutMs / 1000) + 20,
      ),
    );

    const task = await autojsService.dispatchTask(
      "device.network.switch",
      { target, timeoutMs: checkTimeoutMs },
      timeout,
      clientId,
      body.priority,
      body.preemptRunning,
      body.mode,
      body.expectedRunningTaskId,
    );

    return c.json({
      ok: true,
      message: `Network switch task to ${target} dispatched successfully`,
      data: {
        taskId: task.taskId,
        status: task.status,
      },
    });
  } catch (error) {
    if (error instanceof TaskScheduleError) {
      return c.json({ ok: false, message: error.message, data: {} }, error.status);
    }
    const message = error instanceof Error ? error.message : String(error);
    console.error("[HTTP] Error creating network switch task:", error);
    return c.json({ ok: false, message, data: {} }, 500);
  }
}
