export const DSH_LOCAL_PROVIDER_LABEL = 'Use existing DSH settings'

export const DSH_CREDENTIAL_ERRORS = {
  missing: 'Set an API key in DSH on the Runner computer, then try again.',
  format: 'This runtime cannot read the key saved by DSH. On the Runner computer, update dsh-acp to a version that supports this credential format, then try again.',
  permissions: 'On the computer running this runtime, check that only your user can access the DSH credentials file, then try again.',
} as const
