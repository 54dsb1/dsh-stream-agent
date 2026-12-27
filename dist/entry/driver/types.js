                                                               
import { ObservationLedger,                        } from '../../kernel/obs.js';
                                                        
                                                           

                                
                 
                                                                                     
                       
                                                                  
                             
                     
                  
                  
                                            
                  
                               
                                  
                                           
                   
                                                                 
                                                              
                                                              
                                                          
                          
                                               
                      
                                                             
                          
                                                                    
                                       
                                                                                             
                           
                                          
 

/**
 * 0.5.4（P2）：派发波（批次台账的内存形态）。落 `plugin:tf-agent/batch` 时补 settledAtMs/waitedMs。
 */
                                
                  
               
               
                   
                         
                      
                                                              
                            
 

/**
 * 0.5.4（P2）：观测注入的中间形态（#buildInjections 第 2 段先收集、再决定逐条发还是合批发）。
 * `merge` 只在"标准观测块"上出现——回执/去重/部分重叠这三种特殊形态没有统一的
 * handle/key/body 结构，保持逐条（合并只改变块的组织方式，不改变任何一条的语义）。
 */
                                   
                 
                  
                                    
                                                                                         
 

                                  
                
               
                 
                 
                     
 

                                        
             
                
                    
                                                              
                 
 

                                 
                                   
                                                                                                
                                                       
                       
                                  
                                                                
                  
                       
                                
                 
                                                         
                                        
    
                             
                                                                  
                                                  
                                                                                
 

/** 0.5.0（§5.6(1)）：效果账条目（效果压缩的数据源）。 */
                              
                   
                
                 
                 
                   
                                         
                  
 
