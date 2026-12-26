import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import {
  isValidExpectedRunningTaskId,
  isValidMobileTaskMode,
  sanitizeMobileTaskResultSummary,
} from "@this-time-tech/rpa-mobile-protocol";
import { isRecord, type DeviceTaskResult } from "./protocol.js";
import { createTaskResult, type RecordTaskResultInput } from "./outbox-dispatcher.js";
import { DEFAULT_SCENARIO_PORT, type ScenarioExecutionPort, type TaskResultSinkPort } from "./task-client-executor.js";
import type { TaskOrchestrator } from "./task-orchestrator.js";
import type { ScenarioScriptExecutionResult } from "./scenario-bundle-loader.js";

type Queue = Pick<TaskOrchestrator, "currentTask" | "queuedCount" | "submitTask" | "isQueued">;
type Row = { taskId: string; status: string; code: string; data: Record<string,unknown>;
  protocolVersion?: 2; traceId?: string; scriptId?: string; message?: string };
type Lease = { socket: net.Socket };
const LOCAL = /^local_[a-f0-9]{32}$/;
const invalid = { status: "REJECTED", code: "LOCAL_REQUEST_INVALID", data: {} };

/** 只接受本地配置与真实白名单的交集。
 * @param raw 原始配置。
 * @param allowed 服务器已批准的脚本。
 * @returns 已启用集合。
 */
function select(raw: unknown, allowed: readonly string[]): Set<string> {
  return new Set(Array.isArray(raw) ? raw.filter(id => typeof id === "string" && allowed.includes(id)) : []);
}

/** 仅为同一 UID 的本地固定操作提供队列入口。无 TCP、任意参数或执行文件接口。 */
export class LocalTaskBridge implements ScenarioExecutionPort, TaskResultSinkPort {
  private readonly enabled: Set<string>;
  private readonly leaseOnly: Set<string>;
  private readonly leases = new Map<string,Lease>();
  private readonly pending = new Map<string,Row>();
  private readonly ledger: string;
  private readonly server = net.createServer(socket => this.accept(socket));
  private queue!: Queue;
  readonly getActiveScript = (id: string) => this.port.getActiveScript(id);

  /** @param directory 设备私有目录。
   * @param deviceId 本机标识。
   * @param config 受信任配置。
   * @param allowed 脚本白名单。
   * @param sink 远程结果出口。
   * @param port 已激活的客户端场景。
   */
  constructor(private readonly directory: string, private readonly deviceId: string, config: Record<string,unknown>,
    allowed: readonly string[], private readonly sink: TaskResultSinkPort, private readonly port = DEFAULT_SCENARIO_PORT) {
    this.enabled = select(config.localTaskScriptIds, allowed);
    this.leaseOnly = select(config.localLeaseScriptIds, [...this.enabled]);
    this.ledger = path.join(directory,"local-tasks");
  }

  /** @param id 脚本名。 @returns 是否属于同一台受控设备。 */
  isExclusive(id: string): boolean { return this.enabled.has(id); }

  /** @param value 入站请求。 @returns 网络不得冒用本地身份或占用本地租约。 */
  permitsRemote(value: unknown): boolean {
    return isRecord(value) && !(typeof value.taskId === "string" && LOCAL.test(value.taskId)) &&
      !(typeof value.scriptId === "string" && this.leaseOnly.has(value.scriptId));
  }

  /** @param queue 唯一调度器。 @returns 监听完成后返回；未启用时不创建任何文件。 */
  async listen(queue: Queue): Promise<void> {
    if (!this.enabled.size) return;
    this.queue = queue;
    for (const dir of [this.directory,this.ledger]) {
      if (!fs.existsSync(dir)) fs.mkdirSync(dir,{mode:0o700});
      const stat = fs.lstatSync(dir);
      if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o700) throw Error("LOCAL_DIR_UNSAFE");
    }
    this.prune();
    const file = path.join(this.directory,"task.sock");
    if (fs.existsSync(file)) {
      const stat = fs.lstatSync(file);
      if (!stat.isSocket() || stat.uid !== process.getuid?.()) throw Error("LOCAL_SOCKET_UNSAFE");
      const stale = await new Promise<boolean>(resolve => {
        const probe = net.connect(file);
        probe.once("connect",()=>{ probe.destroy(); resolve(false); });
        probe.once("error", e => resolve((e as NodeJS.ErrnoException).code === "ECONNREFUSED"));
      });
      if (!stale) throw Error("LOCAL_SOCKET_IN_USE");
      fs.unlinkSync(file);
    }
    await new Promise<void>((resolve,reject) => {
      this.server.once("error", reject);
      this.server.maxConnections = 40;
      this.server.listen(file, resolve);
    });
    fs.chmodSync(file,0o600);
  }

  /** @returns 停止接收新任务。 */
  close(): void { this.server.close(); }

  /** @returns 清理一天以前的脱敏结果。 */
  private prune(): void {
    for (const name of fs.readdirSync(this.ledger)) {
      if (!LOCAL.test(name) || this.pending.has(name)) continue;
      const file = path.join(this.ledger,name);
      if (fs.lstatSync(file).mtimeMs < Date.now()-86400000) fs.unlinkSync(file);
    }
  }

  /** @param id 内部任务号。 @returns 原记录；崩溃中断只报告未知，不重发。 */
  private read(id: string): Row | undefined {
    const active = this.pending.get(id);
    if (active) return active;
    const file = path.join(this.ledger,id);
    if (!fs.existsSync(file)) return;
    const row = JSON.parse(fs.readFileSync(file,"utf8")) as Row;
    if (row.status === "QUEUED" || row.status === "RUNNING") {
      return {taskId: id.slice(6), status:"FAILURE",code:"LOCAL_OUTCOME_UNKNOWN",data:{ retrySafe: false }};
    }
    return row;
  }

  /** @param socket 同 UID 客户端。 @returns 只接收单行 JSON；租约另允许一次释放。 */
  private accept(socket: net.Socket): void {
    let buffer = "", first = true;
    socket.setTimeout(5000,()=>socket.destroy());
    socket.on("error",()=>socket.destroy());
    socket.setEncoding("utf8");
    socket.on("data", chunk => {
      buffer += chunk;
      if (buffer.length > 1024) { socket.destroy(); return; }
      if (!buffer.includes("\n")) return;
      const line = buffer;
      buffer = "";
      if (!first) { socket.destroy(); return; }
      first = false;
      void this.request(socket,line).catch(() => socket.end(JSON.stringify(invalid)+"\n"));
    });
  }

  /** @param socket 私有连接。 @param line 单个固定请求。 @returns 准入完成后返回。 */
  private async request(socket: net.Socket,line: string): Promise<void> {
    const v = JSON.parse(line);
    const reply = (result: unknown) => { socket.end(JSON.stringify(result)+"\n"); };
    if (!isRecord(v)) return reply(invalid);
    if (v.action === "status" && Object.keys(v).length === 1) {
      return reply({ status:"SUCCESS",code:"LOCAL_STATUS",data:{active:this.queue.currentTask(),queued:this.queue.queuedCount()} });
    }
    if (typeof v.taskId !== "string" || !/^[0-9a-f]{32}$/.test(v.taskId)) return reply(invalid);
    const taskId = "local_"+v.taskId;
    if (v.action === "result" && Object.keys(v).length === 2) {
      return reply(this.read(taskId) ?? {...invalid,code:"LOCAL_TASK_UNKNOWN"});
    }
    const lease = v.action === "lease";
    const { mode, expectedRunningTaskId: expected, scriptId } = v;
    if ((!lease && v.action !== "submit") || typeof scriptId !== "string" || !this.enabled.has(scriptId) ||
        this.leaseOnly.has(scriptId) !== lease ||
        !isValidMobileTaskMode(mode) ||
        (expected !== undefined && (mode !== "IMMEDIATE" || !isValidExpectedRunningTaskId(expected))) ||
        Object.keys(v).some(k=>!["taskId","scriptId","action","mode","expectedRunningTaskId"].includes(k))) return reply(invalid);
    const script = this.getActiveScript(scriptId)?.definition;
    if (!script || script.kind !== "client") return reply(invalid);
    const previous = this.read(taskId);
    if (previous) return reply(lease || (previous.scriptId && previous.scriptId !== scriptId) ? invalid : previous);
    const createdAt = Date.now();
    const timeoutMs = script.defaultTimeoutMs;
    const request = {protocolVersion:2, taskId, traceId:taskId, deviceId:this.deviceId, scriptId, params:{},
      mode, expectedRunningTaskId:expected, createdAt, timeoutMs, expiresAt:createdAt+timeoutMs};
    const row: Row = { protocolVersion:2, taskId:v.taskId, traceId:taskId, scriptId,
      status:"QUEUED",code:"QUEUED",message:"任务排队中",data:{} };
    this.prune();
    fs.writeFileSync(path.join(this.ledger,taskId),JSON.stringify(row),{flag:"wx",mode:0o600});
    this.pending.set(taskId,row);
    if (lease) {
      this.leases.set(taskId,{socket});
      socket.setTimeout(timeoutMs+30000);
    }
    await this.queue.submitTask(request, "local");
    if (!lease) reply(this.read(taskId));
  }

  /** @param id 脚本 ID。 @param ctx 已校验的执行上下文。 @returns 受控执行结果。 */
  async executeClientTask(id: string,ctx: Parameters<ScenarioExecutionPort["executeClientTask"]>[1]): Promise<ScenarioScriptExecutionResult> {
    const row = this.pending.get(ctx.taskId);
    if (!row) return this.port.executeClientTask(id,ctx);
    row.status = row.code = "RUNNING";
    row.message = "任务执行中";
    if (this.leaseOnly.has(id)) {
      const lease = this.leases.get(ctx.taskId);
      if (!lease || lease.socket.destroyed || ctx.signal?.aborted) {
        return {
          status: "FAILURE",
          code: "LOCAL_LEASE_LOST",
          message: "Local caller disconnected",
          data: { retrySafe: true, sideEffectMayHaveOccurred: false },
        };
      }
      const socket = lease.socket;
      return new Promise(resolve=>{
        const cancel = () => { if (!socket.destroyed) socket.write('{"action":"cancel"}\n'); };
        ctx.signal?.addEventListener("abort",cancel,{once:true});
        const done = (ok:boolean) => {
          ctx.signal?.removeEventListener("abort",cancel);
          const code = ok ? "LOCAL_RELEASED" : "LOCAL_LEASE_LOST";
          resolve({
            status: ok ? "SUCCESS" : "FAILURE",
            code,
            message: code,
            data: { sideEffectMayHaveOccurred: true, retrySafe: false },
          });
        };
        socket.removeAllListeners("data");
        let buffer = "";
        socket.on("data",chunk=>{
          buffer+=chunk;
          if(buffer.length>64) socket.destroy();
          else if(buffer === "release\n") done(true);
        });
        socket.once("close",()=>done(false));
        socket.write('{"action":"grant"}\n');
      });
    }
    return this.port.executeClientTask(id,{...ctx,reportCheckpoint:cp=>{
      if (typeof cp.phase === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(cp.phase)) row.data.step = cp.phase;
      return ctx.reportCheckpoint(cp);
    }});
  }

  /** @param input 标准终态。 @returns 本机结果只落私有文件，远程结果沿用原发件箱。 */
  recordAndDispatch(input:RecordTaskResultInput):DeviceTaskResult {
    const {taskId} = input.request;
    if (!LOCAL.test(taskId)) return this.sink.recordAndDispatch(input);
    const finishedAt = Date.now();
    const data = {
      ...this.pending.get(taskId)?.data,
      ...sanitizeMobileTaskResultSummary(input.data),
    };
    // 不把执行器错误详情、设备 ID 或原始脚本返回值写入本地账本。
    const result = createTaskResult({...input, message:input.code, data}, this.deviceId, finishedAt);
    const {deviceId: _private, ...safe} = result;
    const row = {...safe, taskId:taskId.slice(6)};
    const file = path.join(this.ledger,taskId);
    try {
      fs.writeFileSync(file+".tmp", JSON.stringify(row),{mode:0o600});
      fs.renameSync(file+".tmp",file);
    } catch { console.warn("[LOCAL] LOCAL_RESULT_WRITE_FAILED"); }
    this.pending.delete(taskId);
    this.leases.get(taskId)?.socket.end(JSON.stringify(row)+"\n");
    this.leases.delete(taskId);
    return result;
  }
}
