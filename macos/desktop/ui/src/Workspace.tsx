import {useLayoutEffect,useRef} from 'react'
import {brandMark,styleSwitch} from './shared/stylekit.js'
import {harbor,type HarborData} from './shared/harbor.js'

export function Dashboard({devices,places,query,loading,go,omitted}:HarborData) {
  const node=useRef<HTMLDivElement>(null)
  useLayoutEffect(()=>{
    node.current?.replaceChildren(harbor({devices,places,query,loading,go,omitted}))
  },[devices,places,query,loading,go,omitted])
  return <div ref={node} className="workbench"/>
}
export function Mark(){
  const ref=useRef<HTMLDivElement>(null)
  useLayoutEffect(()=>ref.current?.replaceChildren(brandMark()),[])
  return <div className="identity" ref={ref}/>
}
export function SwitchLook(){
  const ref=useRef<HTMLDivElement>(null)
  useLayoutEffect(()=>ref.current?.replaceChildren(styleSwitch()),[])
  return <div className="themes" ref={ref}/>
}
