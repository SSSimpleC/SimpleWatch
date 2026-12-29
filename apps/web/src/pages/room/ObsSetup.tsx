import { useLayoutEffect, useRef, useState } from "react";
import { Icon } from "../../components/Prism.js";
import { IsolationGuide } from "./LiveSources.js";
import {
  obsEncoder,
  obsHardware,
  type ObsHardwareId,
} from "../../obs-hardware.js";
import {
  obsChoiceKey,
  obsPresets,
  obsRateRange,
  validRate,
  savedChoice,
  downloadProfile,
  setupSteps,
  checkSelectedFiles,
  type ObsChoice,
  type ObsPresetId,
  type ObsStep,
} from "../../obs-setup.js";
import "./obs-setup.css";

type CopyTarget = "address" | "token";
interface SetupProps {
  onDismiss: () => void;
  copy: (part: CopyTarget) => void;
  copied: CopyTarget | "both" | "failed" | null;
  available: boolean;
}

const strategies = ["快速导入", "逐项设置", "检查现有配置"] as const;

function initialChoice() {
  const platform = typeof navigator !== "undefined" ? navigator.platform : "";
  try {
    return savedChoice(localStorage.getItem(obsChoiceKey), platform);
  } catch {
    return savedChoice(null, platform);
  }
}
export function ObsSetup(props: SetupProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [choice, setChoice] = useState(initialChoice);
  const [rateText, setRateText] = useState(String(choice.rate));
  const [page, setPage] = useState(0);
  const [editing, setEditing] = useState(false);
  const [step, setStep] = useState(0);
  const [expanded, expand] = useState(false);
  const [download, setDownload] = useState("");
  const [failure, fail] = useState(false);
  const body = useRef<HTMLDivElement>(null);
  const codec = choice.codec ?? "h264";
  const codecLabel = codec === "hevc" ? "H.265" : "H.264";
  const hw = obsEncoder(choice.hardware, codec);
  const preset = obsPresets[choice.preset];
  const format = `${preset.height}p${choice.fps}`;
  const rateOK = validRate(Number(rateText)) && /^[0-9]+$/.test(rateText);
  const steps = setupSteps(choice);
  const entry = steps[step]!;
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  function change(next: ObsChoice) {
    setChoice(next);
    setDownload("");
    fail(false);
    try {
      localStorage.setItem(obsChoiceKey, JSON.stringify(next));
    } catch {
      /* The guide also works without storage. */
    }
  }

  function jump(target: number, index = 0) {
    setEditing(false);
    setPage(target);
    setStep(index);
    body.current?.scrollTo({ top: 0, behavior: "instant" });
  }
  function save() {
    if (!rateOK) return;
    try {
      setDownload(downloadProfile(choice));
      fail(false);
    } catch {
      fail(true);
    }
  }
  return (
    <dialog
      ref={dialog}
      aria-labelledby="obs-title"
      className="obs-setup"
      onCancel={(e) => {
        e.preventDefault();
        props.onDismiss();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) props.onDismiss();
      }}
    >
      <div className="obs-window">
        <header className="obs-title">
          <h2 id="obs-title">
            <Icon name="radio" size={24} />
            OBS 推流助手
          </h2>
          <span>OBS Studio 33</span>
          <button
            type="button"
            className="room-tool"
            aria-label="关闭推流助手"
            onClick={props.onDismiss}
          >
            <Icon name="x" />
          </button>
        </header>
        <div className="obs-body" ref={body}>
          {page !== 0 && (
            <button
              type="button"
              className="obs-summary"
              aria-expanded={editing || !rateOK}
              aria-controls="obs-main"
              onClick={() => setEditing(!editing)}
              disabled={!rateOK}
            >
              <span>
                {hw.short} · {codecLabel} · {format} · {choice.rate / 1000} Mbps
              </span>
              <span>
                {editing ? "收起" : "更改"}{" "}
                <Icon name="chevron-down" size={15} />
              </span>
            </button>
          )}
          <div
            className="obs-primary"
            id="obs-main"
            hidden={page !== 0 && !editing && rateOK}
          >
            <div
              className="obs-codecs"
              role="group"
              aria-label="OBS 视频编码格式"
            >
              {(["h264", "hevc"] as const).map((id) => (
                <button
                  type="button"
                  key={id}
                  aria-pressed={codec === id}
                  onClick={() => change({ ...choice, codec: id })}
                >
                  <strong>{id === "hevc" ? "H.265" : "H.264"}</strong>{" "}
                  {id === "hevc" ? "试用" : "通用（默认）"}
                </button>
              ))}
            </div>
            {codec === "hevc" && (
              <p className="obs-hevc" aria-live="polite">
                同码率下可能保留更多细节。每位观众的浏览器都要支持 WebRTC 接收
                H.265，服务器不转码。有人看不到画面时，请停播，改用 H.264
                重新推流。
              </p>
            )}
            <div className="obs-hardware">
              <label>
                硬件编码器
                <span>
                  <select
                    value={choice.hardware}
                    aria-label="硬件编码器"
                    onChange={(e) =>
                      change({
                        ...choice,
                        hardware: e.target.value as ObsHardwareId,
                      })
                    }
                  >
                    {(Object.keys(obsHardware) as ObsHardwareId[]).map((id) => (
                      <option key={id} value={id}>
                        {obsHardware[id].short} · {obsHardware[id].platform}
                      </option>
                    ))}
                  </select>
                  <Icon name="chevron-down" size={16} />
                </span>
              </label>
              <label>
                视频码率
                <span className="obs-rate">
                  <input
                    type="number"
                    inputMode="numeric"
                    aria-label="视频码率"
                    {...obsRateRange}
                    value={rateText}
                    aria-invalid={!rateOK}
                    onChange={(e) => {
                      const next = e.target.value;
                      setRateText(next);
                      if (validRate(Number(next)) && /^[0-9]+$/.test(next))
                        change({ ...choice, rate: Number(next) });
                    }}
                  />
                  <span>Kbps</span>
                </span>
              </label>
            </div>

            <div className="obs-presets" role="group" aria-label="码率档位">
              {(Object.keys(obsPresets) as ObsPresetId[]).map((id) => {
                const p = obsPresets[id];
                return (
                  <button
                    key={id}
                    type="button"
                    aria-pressed={choice.preset === id}
                    onClick={() => {
                      setRateText(String(p.rate));
                      change({ ...choice, preset: id, rate: p.rate });
                    }}
                  >
                    <strong>
                      {p.label}
                      <Icon name="check" size={15} />
                    </strong>
                    <span>
                      {p.height}p ·{" "}
                      {choice.preset === id && rateOK
                        ? choice.rate / 1000
                        : p.rate / 1000}{" "}
                      Mbps
                    </span>
                  </button>
                );
              })}
            </div>
            <div className="obs-fps" role="group" aria-label="OBS 输出帧率">
              {([60, 30] as const).map((fps) => (
                <button
                  key={fps}
                  type="button"
                  aria-pressed={choice.fps === fps}
                  onClick={() => change({ ...choice, fps })}
                >
                  {fps} fps
                </button>
              ))}
              <span>
                {choice.fps === 60
                  ? "适合运动画面和弹幕"
                  : "降低采集和编码负担"}
              </span>
            </div>
            {!rateOK ? (
              <p className="obs-problem" role="alert">
                请输入 1500–12000 之间、50 的整数倍。点击档位可重置。
              </p>
            ) : (
              <p className="obs-output" aria-live="polite">
                <strong>
                  {preset.width} × {preset.height} · {choice.fps} fps
                </strong>
                <span>
                  {codecLabel} · CBR {choice.rate} Kbps
                </span>
                <span>Opus 立体声 · 192 Kbps</span>
              </p>
            )}
          </div>
          <div className="obs-routes" role="group" aria-label="配置方式">
            {strategies.map((strategy, i) => (
              <button
                key={strategy}
                type="button"
                aria-pressed={page === i}
                onClick={() => jump(i)}
              >
                {strategy}
              </button>
            ))}
          </div>
          {!rateOK ? (
            <p className="obs-muted">请修正视频码率后继续。</p>
          ) : page === 0 ? (
            <section className="obs-fast">
              <div className="obs-export">
                <div>
                  <strong>{hw.name}</strong>
                  <p>
                    {choice.rate === preset.rate
                      ? preset.use
                      : "自定义视频码率"}{" "}
                    · {format}
                  </p>
                </div>
                <button type="button" className="obs-cta" onClick={save}>
                  <Icon name="download" size={18} />
                  下载配置包
                </button>
              </div>

              {failure && (
                <p role="alert" className="obs-problem">
                  下载失败，请改用「逐项设置」。
                </p>
              )}
              {download && (
                <p className="obs-package" role="status">
                  配置名称：<strong dir="ltr">{download}</strong>
                </p>
              )}
              <ol className="obs-instructions">
                <li>
                  <strong>解压后导入</strong>
                  <span>
                    停播并停止录制。首次启动可取消自动配置向导。顶部「配置文件 →
                    导入…」，选解压后直接包含 <code>basic.ini</code> 的文件夹。
                  </span>
                </li>
                <li>
                  <strong>切到新配置</strong>
                  <span>
                    再点「配置文件」，选中刚导入的 SimpleWatch
                    配置，检查名称旁有勾。如提示重启，按提示重启。
                  </span>
                </li>
                <li>
                  <strong>填入推流地址和密钥</strong>
                  <span>
                    设置 → 直播 → 服务选
                    WHIP。下方分别复制到对应栏，令牌不加前缀。下载包不含地址或密钥。
                  </span>
                  <div className="obs-copy-row">
                    {(["address", "token"] as const).map((part) => (
                      <CopyAction key={part} {...props} part={part} />
                    ))}
                  </div>
                </li>
                <li>
                  <strong>检查画面与节目声</strong>
                  <span>
                    到「设置 → 输出 → 直播」确认视频编码器为 {hw.name}。
                    {codec === "hevc" && "没有此选项时请改用 H.264 配置。"}
                    配置不包含场景；检查画面已适配画布，音轨 1
                    仅收节目声，不收通话。点「应用」和「确定」，再点「开始直播」。
                  </span>
                </li>
              </ol>
              <p className="obs-hint">{hw.notice}</p>
              <IsolationGuide
                key={choice.hardware}
                platform={
                  choice.hardware === "apple"
                    ? "macOS"
                    : choice.hardware === "vaapi"
                      ? "Linux"
                      : choice.hardware === "nvidia"
                        ? undefined
                        : "Windows"
                }
              />
              <details className="relay-guide obs-stats">
                <summary>
                  开播后检查 <Icon name="chevron-down" size={17} />
                </summary>
                <ol>
                  <li>
                    房间应显示「正在直播」和「双声道」。只有推流端出现绿色指示，不能证明观众已流畅收到画面。
                  </li>
                  <li>
                    在 OBS「停靠窗口 →
                    统计」中观察运动画面。若「丢弃的帧(网络)」持续增加，先降视频码率。
                  </li>
                  <li>
                    若「由于渲染延迟错过的帧」或「由于编码延迟跳过的帧」持续增加，降低场景负载或选用
                    720p30。
                  </li>
                </ol>
              </details>
            </section>
          ) : page === 1 ? (
            <section className="obs-manual">
              {(step === 0 || expanded) && (
                <p className="obs-muted">
                  停播后修改。要保留原设置，先用「配置文件 →
                  新建…」，取消勾选「显示自动配置向导」。
                </p>
              )}
              <div className="obs-steps" role="group" aria-label="设置步骤">
                {steps.map(({ title }, i) => (
                  <button
                    type="button"
                    key={title}
                    aria-current={!expanded && i === step ? "step" : undefined}
                    onClick={() => {
                      expand(false);
                      jump(1, i);
                    }}
                  >
                    {i + 1} {title}
                  </button>
                ))}
                <button
                  type="button"
                  className="obs-all"
                  aria-pressed={expanded}
                  onClick={() => expand(!expanded)}
                >
                  {expanded ? "分步查看" : "展开全部"}
                </button>
              </div>
              {(expanded ? steps : [entry]).map((current) => (
                <article key={current.title} className="obs-detail">
                  <h3 aria-live="polite">{current.path}</h3>
                  <dl>
                    {current.rows.map((row) => (
                      <div key={row.label}>
                        <dt>
                          {row.label}
                          {row.note && <span>{row.note}</span>}
                        </dt>
                        <dd>
                          {row.copy ? (
                            <CopyAction {...props} part={row.copy} />
                          ) : (
                            row.value
                          )}
                        </dd>
                      </div>
                    ))}
                  </dl>
                  <p className="obs-hint">{current.note}</p>
                </article>
              ))}
            </section>
          ) : (
            <CheckProfile
              key={
                choice.hardware +
                codec +
                choice.preset +
                format +
                String(choice.rate)
              }
              choice={choice}
              steps={steps}
              jump={(i) => {
                expand(false);
                jump(1, i);
              }}
            />
          )}
          {!props.available &&
            (page === 0 || (page === 1 && (step === 0 || expanded))) && (
              <p role="status" className="obs-problem">
                推流凭据暂不可用。可先配置参数，再回到「OBS 推流」重新获取。
              </p>
            )}
          {props.copied === "failed" && (
            <p role="alert" className="obs-problem">
              无法访问剪贴板。请关闭助手，从「OBS 推流」手动复制。
            </p>
          )}
        </div>
        {page === 1 && !expanded && rateOK && (
          <footer className="obs-progress">
            <button
              type="button"
              className="room-light-action"
              disabled={step === 0}
              onClick={() => jump(1, step - 1)}
            >
              <Icon name="chevron-left" size={15} />
              上一步
            </button>
            <span>
              {step + 1} / {steps.length}
            </span>
            <button
              type="button"
              className="obs-cta"
              onClick={() =>
                step === steps.length - 1
                  ? props.onDismiss()
                  : jump(1, step + 1)
              }
            >
              {step === steps.length - 1 ? "完成" : "下一步"}
              <Icon
                name={step === steps.length - 1 ? "check" : "chevron-right"}
                size={16}
              />
            </button>
          </footer>
        )}
      </div>
    </dialog>
  );
}

function CopyAction({
  copy,
  available,
  copied,
  part,
}: SetupProps & { part: CopyTarget }) {
  const label = part === "address" ? "服务器" : "Bearer 令牌";
  return (
    <button
      type="button"
      className="obs-copy"
      disabled={!available}
      aria-label={"复制" + label}
      onClick={() => copy(part)}
    >
      <Icon name={copied === part ? "check" : "copy"} size={16} />
      {copied === part ? "已复制" : label}
    </button>
  );
}

function CheckProfile({
  choice,
  steps,
  jump,
}: {
  choice: ObsChoice;
  steps: ObsStep[];
  jump: (step: number) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [report, update] =
    useState<Awaited<ReturnType<typeof checkSelectedFiles>>>();
  const [message, info] = useState("");
  const [pending, checking] = useState(false);
  async function check(files: File[]) {
    update(undefined);
    info("");
    checking(true);
    try {
      update(await checkSelectedFiles(choice, files));
    } catch {
      info(
        "无法核对。请只选择原始 basic.ini 和 streamEncoder.json，单个文件不超过 256 KB。",
      );
    } finally {
      checking(false);
    }
  }
  return (
    <section className="obs-check">
      <h3>只看需要核对的项目</h3>
      <p>
        在 OBS 顶部「配置文件 → 导出…」。从同一个配置文件夹中同时选中{" "}
        <code>basic.ini</code> 和 <code>streamEncoder.json</code>
        。只在此浏览器内比对，不上传。
      </p>
      <p className="obs-muted">
        不要选择 <code>service.json</code>
        ，其中可能有密钥。简单输出模式若没有编码器文件，请用快速导入。
      </p>
      <input
        ref={input}
        type="file"
        accept=".ini,.json"
        multiple
        hidden
        aria-label="选择 OBS 参数文件"
        onChange={(e) => {
          const files = Array.from(e.currentTarget.files ?? []);
          e.currentTarget.value = "";
          if (files.length) void check(files);
        }}
      />
      <button
        type="button"
        className="obs-cta"
        disabled={pending}
        onClick={() => input.current?.click()}
      >
        <Icon name="search" size={17} />
        {pending ? "检查中…" : "选择两个文件"}
      </button>

      {message && (
        <p role="alert" className="obs-problem">
          {message}
        </p>
      )}
      {report && (
        <>
          <p role="status">
            <strong>
              {report.matched} 项匹配 · {report.issues.length} 项待核对
            </strong>
          </p>
          {choice.hardware === "vaapi" && (
            <p className="obs-hint">
              {obsEncoder(choice.hardware, choice.codec).notice}
            </p>
          )}
          {steps.map((s, i) => {
            const list = report.issues.filter((item) => item.step === i);
            if (!list.length) return null;
            return (
              <article className="obs-detail" key={s.path}>
                <button type="button" onClick={() => jump(i)}>
                  {s.path}
                  <Icon name="chevron-right" size={17} />
                </button>
                <dl>
                  {list.map((item) => (
                    <div key={item.label}>
                      <dt>
                        {item.label}
                        <span>
                          {item.missing
                            ? "未写入，可能为默认值"
                            : "与推荐设置不同"}
                        </span>
                      </dt>
                      <dd>{item.value}</dd>
                    </div>
                  ))}
                </dl>
              </article>
            );
          })}
          <p className="obs-muted">
            仅核对文件中的视频、编码器、音轨和延迟参数。仍需检查直播地址、令牌、采集设备、声音来源和实际推流。
          </p>
        </>
      )}
    </section>
  );
}
