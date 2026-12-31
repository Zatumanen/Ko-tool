// Explicit verified synthetic GREET fixture. Never used with physical devices.
import {createRecoveryIdentityProof} from '../../js/ep133/recoveryIdentityProof.js';
import {recoveryConnectionIdentity} from '../../js/ep133/deviceRuntimeState.js';
export async function proofDevice(info){
  const device={...info,metadata:{...info.metadata}};
  const greetText=Object.entries(device.metadata).map(([key,value])=>key+':'+value+';').join('');
  return {...device,recoveryIdentityProof:await createRecoveryIdentityProof(device,{greetText,assertOrigin(){}})};
}
export function runtimeIdentity(device){return recoveryConnectionIdentity(device);}
