/**
 * Template limits as sourced configuration (TPL-001: "stored as configuration with source and
 * date, not hardcoded"). Values from PROVIDER_FACTS M5, verified 02-12-2026. The platform admin
 * screen (5i) will let these be overridden at runtime (DATA_MODEL `provider_limits`); until
 * then this versioned record is the single place they live.
 */
export interface TemplateLimits {
  provider: 'meta';
  source: string;
  retrievedAt: string;
  nameMax: number;
  headerTextMax: number;
  bodyMax: number;
  footerMax: number;
  buttonsMax: number;
  quickReplyMax: number;
  urlButtonsMax: number;
  phoneButtonsMax: number;
  buttonTextMax: number;
  /** Not in M5; our own cap to keep previews and storage bounded. */
  variablesMax: number;
}

export const META_TEMPLATE_LIMITS: Readonly<TemplateLimits> = Object.freeze({
  provider: 'meta',
  source:
    'developers.facebook.com/docs/whatsapp/business-management-api/message-templates/components; …/templates/overview (PROVIDER_FACTS M5)',
  retrievedAt: '2026-12-02',
  nameMax: 512,
  headerTextMax: 60,
  bodyMax: 1024,
  footerMax: 60,
  buttonsMax: 10,
  quickReplyMax: 10,
  urlButtonsMax: 2,
  phoneButtonsMax: 1,
  buttonTextMax: 25,
  variablesMax: 20,
});
