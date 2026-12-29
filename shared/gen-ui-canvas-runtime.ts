import { CANVAS_DATA_LIMITS, CANVAS_DATA_MESSAGE } from "@shared/canvas-data";
import { REQUEST_FIELD_LIMITS } from "@shared/gen-ui-request";
import { QUESTION_ANSWER_MAX_BYTES } from "@shared/question-protocol";

/**
 * Inline in the app bootstrap, after selecting the runtime and before evaluating App.tsx.
 * Use its React (including for a project kit); do not bundle a second React or import host
 * components into the opaque document. The only privileged operation is directAction,
 * which checks the current browser event and owns the private port in a separate closure.
 */
export const CANVAS_APP_RUNTIME = String.raw`
      const M = builtin?.MantineCore;
      const limits = ${JSON.stringify(REQUEST_FIELD_LIMITS)};
      const zh = (config.locale || globalThis.navigator?.language || "").startsWith("zh");
      const labels = zh ? {
        submit: "提交回答", sendPrompt: "发送消息", fillPrompt: "填入输入框", feedback: "反馈",
        collapse: "收起", expand: "展开表单", required: "请填写此项", empty: "没有匹配的选项",
        tooLong: limit => "合并后的文字（含字段名）超过 " + limit + " 个字符，请缩短后重试。",
        tooLarge: "回答总量超过 16 KiB，请缩短后重试。",
        invalid: "请检查表单字段和内容长度后重试。"
      } : {
        submit: "Submit answer", sendPrompt: "Send message", fillPrompt: "Fill composer", feedback: "Feedback",
        collapse: "Collapse", expand: "Expand form", required: "This field is required", empty: "No matching options",
        tooLong: limit => "The combined text, including field labels, exceeds " + limit + " characters. Shorten it and try again.",
        tooLarge: "The answer exceeds 16 KiB. Shorten it and try again.",
        invalid: "Check the form fields and response length, then try again."
      };
      const validName = name => typeof name === "string" && stateName.test(name) &&
        !name.startsWith("__nf") && name !== "prototype" && !Object.hasOwn(Object.prototype, name);
      // A direct answer must never silently drop fields, stringify nested values or truncate.
      const answer = (fields, message = "") => {
        if (!config.interactive || !fields || typeof fields !== "object" || Array.isArray(fields) ||
            typeof message !== "string" || message.length > limits.text) return false;
        const prototype = Object.getPrototypeOf(fields);
        if (prototype !== null && prototype !== Object.prototype) return false;
        const names = Object.keys(fields);
        if (!names.length || names.length > limits.fields) return false;
        const clean = Object.create(null);
        let room = ${QUESTION_ANSWER_MAX_BYTES};
        for (const name of names) {
          if (!validName(name)) return false;
          const value = fields[name];
          const items = Array.isArray(value) ? value : [value];
          if (items.length > limits.items) return false;
          for (const item of items) {
            if (typeof item === "string") {
              if (item.length > limits.text) return false;
            } else if (item !== null && typeof item !== "boolean" && !Number.isFinite(item)) return false;
            room -= JSON.stringify(item).length;
            if (room < 0) return false;
          }
          clean[name] = value;
        }
        if (encoder.encode(JSON.stringify({fields: clean, message})).length > ${QUESTION_ANSWER_MAX_BYTES}) return false;
        return directAction({action: "submit", fields: clean, message, value: message.trim() || labels.submit});
      };
      const action = (name, value, targetNarratorId) => {
        const maxLength = name === "sendPrompt" ? limits.text : name === "openCanvas" ? 2048 : name === "fillPrompt" ? 4000 : 4096;
        if (!config.interactive || typeof value !== "string" || value.length > maxLength || !value.trim()) return false;
        if (name === "sendPrompt" && value.trimStart().startsWith("/")) return false;
        if (targetNarratorId !== undefined && (typeof targetNarratorId !== "string" ||
            !/^[A-Za-z0-9_-]{1,200}$/.test(targetNarratorId))) return false;
        return directAction({action: name, value, ...(targetNarratorId === undefined ? {} : {targetNarratorId})});
      };
      if (config.interactive) style(
        '.nf-canvas-form{overflow-wrap:anywhere;min-width:0;box-sizing:border-box}' +
        '.nf-canvas-float{position:fixed;inset-inline-end:var(--mantine-spacing-sm,12px);bottom:var(--mantine-spacing-sm,12px);z-index:200;max-width:calc(100% - 2 * var(--mantine-spacing-sm,12px))}' +
        '.nf-canvas-float[data-open=true]{width:24rem}' +
        '.nf-canvas-heading{flex:1;min-width:0}' +
        '.nf-canvas-native{display:grid;gap:1rem;max-height:calc(100dvh - 2rem);overflow:auto;border:1px solid ButtonBorder;background:Canvas;color:CanvasText;padding:1rem;border-radius:.5rem}' +
        '.nf-canvas-native label{display:grid;gap:.25rem;min-width:0}' +
        '.nf-canvas-native :is(input,textarea,select,button){min-width:0;font:inherit;padding:.375rem}' +
        '.nf-canvas-native button{justify-self:end;cursor:pointer}'
      );
      function CanvasForm({title, fields, message = "", action = "submit", submitLabel, targetNarratorId, floating}) {
        if (!config.interactive) return null;
        const [open, setOpen] = React.useState(true);
        const [draft, setDraft] = React.useState({});
        const [errors, setErrors] = React.useState({});
        const [failure, setFailure] = React.useState(false);
        const heading = title || labels.feedback;
        const inputs = fields ?? [{name:"feedback", type:"textarea", label:labels.feedback, required:true}];
        const problem = h(M ? M.Input.Error : "span", {role:"alert"}, failure || labels.invalid);
        if (!Array.isArray(inputs) || !inputs.length || inputs.length > limits.fields ||
            !["submit", "sendPrompt", "fillPrompt"].includes(action) ||
            inputs.some(field => !validName(field?.name)) ||
            new Set(inputs.map(field => field.name)).size !== inputs.length) return problem;
        const values = Object.fromEntries(inputs.map(field => [field.name,
          draft[field.name] ?? (field.type === "checkbox" ? false : "")]));
        const send = () => {
          const missing = {};
          for (const {name, required} of inputs) {
            if (required && (values[name] === false || !String(values[name]).trim())) missing[name] = labels.required;
          }
          setErrors(missing);
          if (Object.keys(missing).length) return;
          if (action === "submit") {
            if (encoder.encode(JSON.stringify({fields:values, message})).length > ${QUESTION_ANSWER_MAX_BYTES}) return setFailure(labels.tooLarge);
            return setFailure(api.submit(values, message) ? false : labels.invalid);
          }
          const text = [message, ...inputs.map(({name, label}) => (label || name) + ": " + values[name])].filter(Boolean).join("\n");
          const limit = action === "sendPrompt" ? limits.text : 4000;
          if (text.length > limit) return setFailure(labels.tooLong(limit));
          const sent = action === "sendPrompt" ? api.sendPrompt(text, targetNarratorId) : api.fillPrompt(text);
          setFailure(sent ? false : labels.invalid);
        };
        const control = ({name, label = name, type = "text", placeholder = label, required, options = []}) => {
          const value = values[name];
          const update = next => {
            setDraft({...draft, [name]: next});
            setErrors({...errors, [name]: undefined});
            setFailure(false);
          };
          const check = type === "checkbox";
          const props = {name, required, onChange: e => update(check ? e.currentTarget.checked : e.currentTarget.value),
            ...(check ? {checked: value} : {value, placeholder, maxLength: limits.text})};
          if (!M) {
            // A project kit does not ship the built-in Mantine runtime or its provider.
            const field = type === "select" ? h("select", {name, required, value, onChange: props.onChange},
              h("option", {value:""}, placeholder), ...options.map(option => h("option", {key:option}, option)))
              : type === "textarea" ? h("textarea", {...props, rows:3}) : h("input", {...props, type:check ? "checkbox" : "text"});
            return h("label", {key:name}, label + (required ? " *" : ""), field, errors[name] && h("span", {role:"alert"}, errors[name]));
          }
          const common = {key:name, label, error:errors[name]};
          if (check) return h(M.Checkbox, {...props, ...common, label:required ? h(M.Input.Label, {labelElement:"span", required}, label) : label});
          if (type === "select") return h(M.Select, {...common, name, placeholder, required, data:options,
            value:value || null, onChange: next => update(next ?? ""), allowDeselect:!required,
            onDropdownOpen: () => { if (errors[name]) setErrors({...errors, [name]:undefined}); },
            searchable:options.length > 15, nothingFoundMessage:labels.empty, comboboxProps:{floatingStrategy:"fixed"}});
          if (type === "textarea") return h(M.Textarea, {...props, ...common, autosize:true, minRows:3, maxRows:6,
            bottomSection:h(M.Text, {size:"xs", ta:"right", c:value.length >= limits.text ? "red" : undefined}, value.length + "/" + limits.text)});
          return h(M.TextInput, {...props, ...common});
        };
        const toggle = floating && h(M?.Button ?? "button", {type:"button", "aria-expanded":open,
          ...(M ? {variant:"default"} : {}), onClick: () => setOpen(!open)}, open ? labels.collapse : labels.expand);
        const submit = h(M?.Button ?? "button", {type:"button", onClick:send}, submitLabel || labels[action]);
        const frame = {role:"form", "aria-label":heading, className:"nf-canvas-form"};
        const body = !M ? h("section", {...frame, className:frame.className + " nf-canvas-native"},
          h("strong", null, heading), toggle, ...inputs.map(control), failure && problem, submit)
          : h(M.Paper, {...frame, withBorder:true, shadow:floating ? "md" : undefined},
            h(floating ? M.ScrollArea.Autosize : React.Fragment, floating ? {mah:"calc(100dvh - 2rem)", type:"auto"} : null,
              h(M.Stack, {gap:"md", p:"md"},
                h(M.Group, {wrap:"nowrap", gap:"sm"}, h(M.Title, {order:4, c:"var(--mantine-color-bright)", className:"nf-canvas-heading"}, heading), toggle),
                ...inputs.map(control), failure && problem, h(M.Group, {justify:"flex-end"}, submit))));
        if (!floating) return body;
        const panel = h("div", {className:"nf-canvas-float", "data-open":open}, open ? body : toggle);
        return M ? h(M.Portal, null, panel) : panel;
      }
      // Reads need no gesture: they carry the viewer's data into this offline frame and
      // nothing out of it. The host decides what each query may return.
      const dataType = ${JSON.stringify(CANVAS_DATA_MESSAGE)};
      const dataListeners = new Map();
      let lastData = 0;
      const openData = (query, input, live, listener) => {
        const id = ++lastData;
        dataListeners.set(id, listener);
        parent.postMessage({type:dataType, op:"open", id, query, input:input ?? {}, live}, "*");
        return () => { if (dataListeners.delete(id)) parent.postMessage({type:dataType, op:"close", id}, "*"); };
      };
      if (config.interactive) window.addEventListener("message", event => {
        if (event.source === parent && event.data?.type === dataType) dataListeners.get(event.data.id)?.(event.data);
      });
      // The key is also the request, so an input object made anew on each render is not a change.
      const dataKey = (query, input) => {
        try {
          const key = JSON.stringify([query, input ?? {}]);
          return typeof query === "string" && encoder.encode(key).length <= ${CANVAS_DATA_LIMITS.inputBytes} ? key : null;
        } catch { return null; }
      };
      const dataView = (status, data = null, error = null) => ({status, data, error});
      const useData = (query, input) => {
        const idle = query === null || query === undefined;
        const key = config.interactive && !idle ? dataKey(query, input) : null;
        const [held, setHeld] = React.useState({key:null, view:null});
        React.useEffect(() => {
          if (key === null) return;
          const [name, value] = JSON.parse(key);
          return openData(name, value, true, frame => setHeld(previous => ({key, view:
            frame.status === "live" ? dataView("live", frame.data)
            : frame.status === "error" ? dataView("error", null, frame.code)
            : dataView("reconnecting", previous.key === key ? previous.view?.data ?? null : null)})));
        }, [key]);
        if (!config.interactive) return dataView("unavailable");
        if (idle) return dataView("loading");
        if (key === null) return dataView("error", null, "invalid");
        return held.key === key ? held.view : dataView("loading");
      };
      const read = (query, input) => new Promise((resolve, reject) => {
        if (!config.interactive) return reject(new Error("unavailable"));
        const key = dataKey(query, input);
        if (key === null) return reject(new Error("invalid"));
        const close = openData(query, JSON.parse(key)[1], false, frame => {
          if (frame.status === "reconnecting") return;
          close();
          if (frame.status === "live") resolve(frame.data);
          else reject(new Error(frame.code));
        });
      });
      // Every canvas.Agent on the page shares one query, so a graph of sessions costs one slot.
      const agents = {mounted:new Map(), views:new Map(), listeners:new Set(), close:[], key:""};
      const followAgents = () => {
        const ids = [...agents.mounted.keys()].sort();
        const key = ids.join("\n");
        if (key === agents.key) return;
        agents.key = key;
        for (const close of agents.close) close();
        agents.close = [];
        for (let start = 0; start < ids.length; start += ${CANVAS_DATA_LIMITS.ids}) {
          const part = ids.slice(start, start + ${CANVAS_DATA_LIMITS.ids});
          agents.close.push(openData("narrators.get", {ids:part, recentTools:true}, true, frame => {
            // A lost connection or a failed read is retried; until then the last known row stands.
            if (frame.status === "reconnecting") return;
            const rows = new Map((frame.data?.items ?? []).map(row => [row.id, row]));
            for (const id of part) if (frame.status === "live" || !agents.views.has(id)) agents.views.set(id, {session:rows.get(id) ?? null, error:!rows.has(id)});
            for (const notify of agents.listeners) notify();
          }));
        }
      };
      function CanvasAgent({id, title}) {
        const [, redraw] = React.useReducer(count => count + 1, 0);
        const live = config.interactive && typeof id === "string" && /^[A-Za-z0-9_-]{1,200}$/.test(id);
        React.useEffect(() => {
          if (!live) return;
          agents.mounted.set(id, (agents.mounted.get(id) ?? 0) + 1);
          agents.listeners.add(redraw);
          queueMicrotask(followAgents);
          return () => {
            const left = agents.mounted.get(id) - 1;
            if (left) agents.mounted.set(id, left); else { agents.mounted.delete(id); agents.views.delete(id); }
            agents.listeners.delete(redraw);
            queueMicrotask(followAgents);
          };
        }, [id, live]);
        const {session = null, error = false} = live ? agents.views.get(id) ?? {} : {};
        const props = {session, error, title:String(title ?? id ?? ""), chinese:zh,
          onOpen:live ? () => { api.openNarrator(id); } : undefined,
          onStop:live ? () => { api.run("narrators.interrupt", {id}); } : undefined};
        if (M) return h(builtin.CanvasAgent, props);
        // A project kit has no Mantine and so no look of the panel to share: the same facts, plainly.
        const tools = session?.status === "working" ? session.recentTools ?? [] : [];
        return h("div", {className:"nf-canvas-native"},
          h("button", {type:"button", disabled:!live || error, onClick:props.onOpen}, session?.title || props.title),
          session && h("span", null, session.status),
          ...tools.map(tool => h("code", {key:tool.toolUseId}, tool.toolName + " " + (Object.values(tool.inputSummary ?? {})[0] ?? ""))),
          session?.status === "working" && h("button", {type:"button", onClick:props.onStop}, zh ? "停止" : "Stop"));
      }
      // The host checks the command, says what it does and runs it as the viewer.
      const run = (name, input) => {
        if (!config.interactive || typeof name !== "string") return false;
        const key = dataKey(name, input);
        return key !== null && directAction({action:"run", value:name, input:JSON.parse(key)[1]});
      };
      const api = Object.freeze({
        interactive: config.interactive,
        useData,
        read,
        submit: answer,
        run,
        sendPrompt: (text, target) => action("sendPrompt", text, target),
        fillPrompt: text => action("fillPrompt", text),
        openCanvas: (href, target) => action("openCanvas", href, target),
        openFile: path => action("openFile", path),
        openNarrator: id => action("openNarrator", id),
        openLink: href => action("openLink", href),
        persist: bridge.persist,
        restored: bridge.restored,
        Agent: CanvasAgent,
        Form: props => h(CanvasForm, {...props, floating:false}),
        FloatingForm: props => h(CanvasForm, {...props, floating:true}),
      });
      globalThis.canvas = api;
`;
