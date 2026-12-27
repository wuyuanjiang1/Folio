use std::path::PathBuf;
use windows_registry::CURRENT_USER;

const RUN: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
const STARTUP: &str = "CloudreveDesktopLink";
const APPROVED: &str = r"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run";
const VERBS: [(&str,&str);2] = [
    (r"Software\Classes\Directory\shell\CloudreveDesktopLink.Share", "%1"),
    (r"Software\Classes\Directory\Background\shell\CloudreveDesktopLink.Share", "%V"),
];

fn exe() -> Result<String,String> {
    let target: PathBuf = std::env::current_exe().map_err(|e| e.to_string())?;
    target.into_os_string().into_string().map_err(|_|"无法读取程序路径。".to_owned())
}

fn read(key:&str, name:&str)->Option<String>{
    CURRENT_USER.open(key).and_then(|k|k.get_string(name)).ok()
}
fn command()->Result<String,String>{
    Ok(format!("\"{}\" --autostart",exe()?))
}

fn blocked() -> bool {
    CURRENT_USER.open(APPROVED).and_then(|k|k.get_value(STARTUP))
        .is_ok_and(|v|matches!(v.first(),Some(3|7)))
}

pub fn startup() -> Result<bool,String> {
    Ok(read(RUN,STARTUP).as_ref()==Some(&command()?) && !blocked())
}

pub fn set_startup(enable:bool)->Result<bool,String> {
    let value=command()?;
    let key=CURRENT_USER.create(RUN).map_err(|e|e.to_string())?;
    if let Ok(old)=key.get_string(STARTUP) {
        if old!=value {
            return Err("已有其他安装位置注册了启动项，请先关闭旧版的登录启动。".into())
        }
    }
    if enable {
        if blocked(){return Err("Windows 已禁用此启动项，请在「设置 → 应用 → 启动」中重新启用 Cloudreve Desktop Link。".into())}
        if value.encode_utf16().count()>260{return Err("程序路径过长，请选择更短的安装路径。".into())}
        key.set_string(STARTUP,value).map_err(|e|e.to_string())?;
    } else if key.get_string(STARTUP).is_ok(){
        key.remove_value(STARTUP).map_err(|e|e.to_string())?;
    }
    startup()
}

fn verb_command(exe:&str, target:&str)->String{
    format!("\"{exe}\" --share-folder \"{target}\"")
}

pub fn shell_menu()->Result<bool,String>{
    let exe=exe()?;
    Ok(VERBS.iter().all(|(key,token)|read(&format!(r"{key}\command"),"")==Some(verb_command(&exe,token))))
}

pub fn set_shell_menu(enabled:bool)->Result<bool,String>{
    let exe=exe()?;
    for (key,token) in VERBS {
        if let Some(old)=read(&format!(r"{key}\command"),""){
            if old!=verb_command(&exe,token){
                return Err("另一个版本已注册该右键菜单，请先从旧版关闭。".into())
            }
        }
    }
    for (key,token) in VERBS {
        if enabled{
            let item=CURRENT_USER.create(key).map_err(|e|e.to_string())?;
            item.set_string("", "用 Cloudreve 共享此文件夹…").map_err(|e|e.to_string())?;
            item.set_string("Icon",format!("\"{exe}\",0")).map_err(|e|e.to_string())?;
            item.set_string("MultiSelectModel","Single").map_err(|e|e.to_string())?;
            let cmd=item.create("command").map_err(|e|e.to_string())?;
            cmd.set_string("",verb_command(&exe,token)).map_err(|e|e.to_string())?;
        }else if read(&format!(r"{key}\command"),"")==Some(verb_command(&exe,token)){
            CURRENT_USER.remove_tree(key).map_err(|e|e.to_string())?;
        }
    }
    shell_menu()
}
