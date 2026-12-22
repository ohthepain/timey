import { useRef } from 'react';
import type { Attachment, DesignSkill } from './useProjectChatBridge';

type Props = {
  skills?: DesignSkill[];
  prototype: boolean;
  target: string;
  selected: boolean;
  attachments: Attachment[];
  disabled: boolean;
  text: string;
  submit: (prompt: string) => Promise<void>;
};

function request(skill: DesignSkill, target: string, form?: HTMLFormElement) {
  const data = new FormData(form);
  const field = (name: string, fallback: string) => String(data.get(name) ?? '').trim() || fallback;
  const values: Record<string, string> = {
    target,
    reference: field('url', 'the attached reference screenshot'),
    brand: field('brand', 'the current brand'),
    cta: field('cta', 'the existing action'),
    audience: field('audience', 'the intended audience'),
  };
  return (
    '/' +
    skill.name +
    ' ' +
    skill.request.replace(/\{(target|reference|brand|cta|audience)\}/g, (_, key) => values[key])
  );
}

function validReference(value: string) {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password;
}

function ReferenceFields({ screenshot }: { screenshot?: Attachment }) {
  return (
    <>
      <label>
        Reference URL
        <input
          name="url"
          type="url"
          required={!screenshot}
          placeholder="https://…"
          onChange={(event) => {
            const input = event.currentTarget;
            input.setCustomValidity(
              input.value && !validReference(input.value) ? 'Use an HTTP or HTTPS URL without login credentials.' : ''
            );
          }}
        />
      </label>
      <small>
        {screenshot
          ? 'Leave blank to use ' + screenshot.name
          : 'Or attach a screenshot to the chat first. Some sites require a screenshot.'}
      </small>
      <label>
        Brand <input name="brand" placeholder="Current brand" />
      </label>
      <label>
        Primary CTA <input name="cta" placeholder="Keep the existing action" />
      </label>
    </>
  );
}

function PromptSetup({
  skill,
  target,
  screenshot,
  submit,
  disabled,
}: { skill: DesignSkill; screenshot?: Attachment } & Pick<Props, 'target' | 'submit' | 'disabled'>) {
  const dialog = useRef<HTMLDialogElement>(null);
  function send(form: HTMLFormElement) {
    const prompt = request(skill, target, form);
    form.reset();
    dialog.current?.close();
    void submit(prompt);
  }
  if (skill.input === 'none')
    return (
      <button type="button" title={request(skill, target)} onClick={() => void submit(request(skill, target))}>
        {skill.label}
      </button>
    );
  return (
    <>
      <button type="button" onClick={() => dialog.current?.showModal()}>
        {skill.label}
      </button>
      <dialog className="chat-prompt-dialog" aria-label={skill.label} ref={dialog}>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            send(event.currentTarget);
          }}
        >
          <strong>{skill.label}</strong>
          <small>For {target}</small>
          {skill.input === 'reference' ? (
            <ReferenceFields screenshot={screenshot} />
          ) : (
            <label>
              Target audience
              <input name="audience" required pattern=".*\S.*" placeholder="For example, first-time drummers" />
            </label>
          )}
          <div>
            <button type="button" onClick={() => dialog.current?.close()}>
              Cancel
            </button>
            <button type="submit" disabled={disabled}>
              Send request
            </button>
          </div>
        </form>
      </dialog>
    </>
  );
}

function suggestedSkills(skills: DesignSkill[], text: string, contexts: Record<DesignSkill['context'], boolean>) {
  const draft = text.trim();
  if (!draft) return skills.filter((skill) => contexts[skill.context]);
  const prefix = draft.match(/^[/$]([a-z0-9-]*)$/)?.[1];
  if (prefix === undefined) return [];
  return skills.filter((skill) => skill.name.startsWith(prefix));
}
function groupSuggestions(skills: DesignSkill[], text: string, contexts: Record<DesignSkill['context'], boolean>) {
  const choices = suggestedSkills(skills, text, contexts);
  const others = choices.slice(4);
  if (!text.trim()) others.push(...skills.filter((skill) => skill.context === 'manual'));
  return { visible: choices.slice(0, 4), others };
}
export function ChatSuggestions({
  skills = [],
  target,
  prototype,
  selected,
  text,
  attachments,
  disabled,
  submit,
}: Props) {
  const contexts = { page: !selected, selection: selected, prototype, manual: false, always: true };
  const { visible, others } = groupSuggestions(skills, text, contexts);
  if (visible.length + others.length === 0) return null;
  const screenshot = attachments.find((file) => file.mime.startsWith('image/'));
  const render = (skill: DesignSkill) => (
    <PromptSetup key={skill.name} {...{ skill, screenshot, target, submit, disabled }} />
  );
  return (
    <fieldset aria-label="Suggested prompts" disabled={disabled} className="chat-suggestions">
      {visible.map(render)}
      {others.length > 0 && (
        <details>
          <summary>More skills</summary>
          {others.map(render)}
        </details>
      )}
    </fieldset>
  );
}
