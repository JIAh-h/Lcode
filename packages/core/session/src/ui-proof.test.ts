import { describe, expect, it } from 'vitest'
import { uiProofsOf } from './ui-proof.ts'

describe('界面证据解码', () => {
  const entry = {step:1, op:'assert', target:'Ready', ok:true, elapsed:5}
  const proof = {target:'demo.exe',root:'root',mobile:false,status:'passed',entries:[entry]}
  const image = {type:'image-ref',hash:'f'.repeat(64),mediaType:'image/png',bytes:105}
  const shot = { ...entry,step:2,target:'',op:'screenshot',image }
  const decode = (entries:unknown[]) => uiProofsOf({uiProofs:[{...proof,entries}]})
  it('不接受缺字段、乱序、无效截图和伪造通过的记录', () => {
    for (const p of [null,{}, {...proof, mobile:1},{...proof, entries:[]},{...proof,entries:Array(13).fill(entry)}])
      expect(uiProofsOf({uiProofs:[p]})).toEqual([])
    for (const e of [null, {...entry,step:5}, {...entry,elapsed:-1}, {...entry,target:''}, {...entry,op:'script'}])
      expect(decode([e])).toEqual([])
    expect(decode([{...entry,ok:false},shot])).toEqual([])
    for (const ref of [undefined, {...image,bytes:0}, {...image,mediaType:'text/plain'}, {...image,hash:'bad'}])
      expect(decode([entry,{...shot,image:ref}])).toEqual([])
    expect(decode([entry,{...shot,op:'observe'}])).toEqual([])
    expect(decode([{...entry,op:'wait'}])).toEqual([])
    expect(decode([entry,shot])).toHaveLength(1)
  })
})
