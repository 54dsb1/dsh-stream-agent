import { isLang } from '../../kernel/control-bar.js';
import { sanitizeLimitPatch,                  } from '../../kernel/limits.js';
import { isChannelId, isLegacyModeId, isTierId, normalizeAgentMode } from '../../kernel/modes.js';
import { parseSwitchValue } from '../control-state.js';
                                                                                

// Input accepted by the runtime. CLI and control bar already have typed edits.
                              
                    
                 
                 
                 
                   
                          
                        
                       
                                                          
 

                          
            
               
                  
                     
                    
 

                         
           
                      
                       
                  
  

function invalidLimits(ignored          )          {
  return { ok: false, code: 'invalid-limit', detail: ignored.join('; '), ignored };
}

export function parseControlEdit(input             , control                        )                      {
  const patch               = {};
  if (input.mode !== undefined) {
    const mode = normalizeAgentMode(input.mode);
    if (mode) patch.mode = mode;
    else if (isLegacyModeId(input.mode)) patch.mode = input.mode;
    else return { ok: false, code: 'invalid-mode' };
  }
  if (input.channel !== undefined) {
    if (!isChannelId(input.channel)) return { ok: false, code: 'invalid-channel' };
    patch.channel = input.channel;
  }
  if (input.tier !== undefined) {
    if (!isTierId(input.tier)) return { ok: false, code: 'invalid-tier' };
    patch.tier = input.tier;
  }
  if (input.lang !== undefined) {
    if (!isLang(input.lang)) return { ok: false, code: 'invalid-lang' };
    patch.lang = input.lang;
  }
  for (const key of ['contextFold', 'contextRaw']         ) {
    if (input[key] === undefined) continue;
    const value = parseSwitchValue(input[key]);
    if (value === undefined) return { ok: false, code: 'invalid-switch', detail: `${key} 不是 on/off` };
    patch[key] = value;
  }
  for (const key of ['channel', 'tier', 'lang', 'contextFold', 'contextRaw']         ) {
    const modeAxis = patch.mode !== undefined && (key === 'channel' || key === 'tier');
    const disablesRaw = key === 'contextRaw' && control.contextRaw && patch.contextFold === true;
    const disablesFold = key === 'contextFold' && control.contextFold && patch.contextRaw === true;
    if (patch[key] === undefined && !modeAxis && !disablesRaw && !disablesFold) continue;
    const source = control[`${key}Source`];
    if (source === 'config' || source === 'env') {
      return { ok: false, code: 'locked', detail: `${key} 由装配配置或环境变量锁定` };
    }
  }
  if (input.limits !== undefined) {
    const parsed = sanitizeLimitPatch(input.limits, 'control-panel:limits');
    if (parsed.warnings.length) return invalidLimits(parsed.warnings);
    patch.limits = parsed.values;
    patch.limitsReplace = input.limitsReplace === true || input.limits === null;
  }
  let budget                         ;
  if (input.budget != null) {
    const { maxSteps, maxInputTokens } = input.budget;
    const parsed = sanitizeLimitPatch({ maxSteps, maxInputTokens }, 'control-panel:budget');
    if (parsed.warnings.length) return invalidLimits(parsed.warnings);
    if (!Object.keys(parsed.values).length) return { ok: false, code: 'invalid-budget' };
    budget = parsed.values;
  }
  if (!Object.keys(patch).length && !budget) return { ok: false, code: 'empty' };
  return { ok: true, patch, budget, legacy: isLegacyModeId(patch.mode) };
}
