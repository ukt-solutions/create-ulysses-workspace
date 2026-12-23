// The hooks that run in-process, as function hooks in the plugin's hooks
// module (hooks.json → "modules"), rather than as a .mjs command hook of
// their own. Each is named as workspace.json `disabledHooks` names it, so the
// audits that count and check hooks by name see these beside the .mjs ones.
// A name may be in both places while a hook is only partly ported.
export const FUNCTION_HOOKS = Object.freeze(['bash-output-advisory', 'gitlab-link-previews', 'repo-write-detection', 'workspace-update-check']);
