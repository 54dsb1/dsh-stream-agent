// Typed entry options and input validation.
                                                                     
                                                            
import {
  PROTOCOL_SECTION_IDS, asProtocolLevel,                                            
} from '../kernel/protocol.js';
                                                 
                                                                             
                                                     
                                                                       

// ---------------------------------------------------------------------------
// ⑤ apply —— Cordis 函数插件入口（生产 preset 挂载；F1 路线接管）
// ---------------------------------------------------------------------------
                                  
                                                                                  
                       
                             
                                                                 
                                                                 
                                                               
                                                              
                    
                 
                           
     
                                             
                                                                  
                                                                               
     
                   
                                             
                                                        
                        
                                                  
                                
                        
                               
                                     
                                                     
                                                                       
                                                    
                                                                                
                                                       
                                                                           
                       
                                                                                                         
                                                                                        
                       
                      
                               
                                               
                          
                            
                                                                    
                   
                                                                    
                
                                          
                
                     
                   
                                    
                               
                              
                                        
                                      
                    
                          
                               
                                                         
                          
                         
                                                
                                                                      
                                            
                                                          
                                         
                                                                                      
                       
                      
                        
                           
                                
                           
                                               
                          
                          
                                   
                            
                        
                                                
                              
                                                            
                                              
                                          
                        
                                                     
                                     
                                                                 
                       
                                                                          
                             
                                                                                
                        
                                                                      
                                
                                                 
                         
                                                                      
                           
                                                     
                       
                                                          
                                                           
                                                       
                    
                                                
                                                                  
                               
                                                                          
                                                       
               
                      
                    
                      
                         
    
                                                                             
                                                    
                                                                         
                                                          
                                     
                                                    
                                                
                                                        
                               
                                                          
                                                                
                                                          
                                                  
                                                 
                         
                      
                      
                             
    
                                                         
                                                           
                                        
                     
                      
                                  
                                                                  
                                                                          
                           
    
                                                            
                                                                 
                              
                                  
                      
                         
                          
                               
                           
                            
                            
                             
                                                       
                               
                  
                        
                      
                      
                                 
                              
                        
                                 
                                                                            
                            
                                          
                             
    
                                                    
                                                             
                                                      
                                          
                                                      
                                                                            
                                                               
                                         
                                                                 
                                             
                                                 
                                                                                                     
                                                                                                                                  
                                                             
                                                        
                                   
                                                              
                                                        
                                                              
                             
                                                                                                                                             
                                                  
                      
                                      
                        
                                                       
                             
                                                                 
                                            
                              
                             
                             
                                
                                                             
                                                              
                                                                         
                                                
                                                              
                                                    
                            
                                                                  
                          
                         
                                                                      
                       
                                 
                            
                                                              
                                            
                                                                 
                                                   
                                                                               
                                                                
                                             
                 
                     
                  
                  
                           
                  
    
                                                                
                                                      
                                                                     
                                                               
                        
                                        
                               
                             
                        
                        
                                                              
                              
                                                                            
                                             
                         
                                           
                                             
                                                    
                          
                                                                                              
                                        
                                                            
                                   
                       
                                                                                           
                        
                                                                               
                                
                                                                 
                                   
                             
                                                                 
                           
                                                                      
                                                               
                                                                        
                 
                      
                 
                            
                          
                          
    
                       
                                                           
                          
                                                                 
                                         
                                                                
                           
                                             
                         
                                                                                          
                        
                                                                                       
                          
                                                                                                                                                 
                                                 
                                                                                             
                           
                                                                             
                             
                                       
                        
                                                         
                            
                                                                   
                         
                                                                         
                                                                     
                            
                                                                                                 
                    
                                      
                
                                                                        
                             
 

/**
 * v0.4.0 → 0.5.0：装配 config 的工具面档位归一（未知值回 standard）。
 * 0.5.0 D2 修复：'off' 档**已删除**——它曾把第三方工具砍到完全不可达（§4.3）；
 * 工具面策略走 surfacePolicy（reserved-only 默认 = 透传），'off' 值由调用方告警。
 */
export function asSurfaceProfile(value                    )                 {
  return value === 'core' || value === 'standard' || value === 'full' ? value : 'standard';
}

/** 0.5.0：surfacePolicy 归一（'profile' 仅回退演练保留；未知值归一 reserved-only）。 */
export function asSurfacePolicy(value                    )                {
  return value === 'profile' ? 'profile' : 'reserved-only';
}

/**
 * v0.4.1：装配 config 的段级增删表 → 类型化协议段配置。
 * 宽松键（拼写错误/前端字段）在这里告警并丢弃——不阻断装载，但绝不静默（红线 5）；
 * 驱动器构造期对非法值 fail-fast（composeProtocolText 抛错），所以必须在入口先洗净。
 */
export function sanitizeProtocolSections(
  value                                     ,
  warn                            ,
)                                                          {
  if (value === undefined) return undefined;
  const cleaned                                              = {};
  for (const [key, flag] of Object.entries(value)) {
    if ((PROTOCOL_SECTION_IDS                     ).includes(key) && typeof flag === 'boolean') {
      cleaned[key                     ] = flag;
    } else {
      warn?.(`[stream-loop] protocolSections 未知段或非布尔值已忽略: ${key}=${String(flag)}（可用: ${PROTOCOL_SECTION_IDS.join(', ')}）`);
    }
  }
  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
}

/** v0.4.1：协议档位（字符串形态）归一 + 未知值告警（归一 full 是 fail-open，告警是红线 5）。 */
export function resolveProtocolLevel(value                    , warn                            )                {
  if (value === undefined) return 'full';
  const level = asProtocolLevel(value);
  if (level !== value) warn?.(`[stream-loop] protocolLevel 未知档位 "${value}"，归一为 full（可用: full|lean|minimal）`);
  return level;
}
