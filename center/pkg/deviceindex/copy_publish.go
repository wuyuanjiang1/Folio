package deviceindex

import (
	"errors"
	"os"
	"path"
)

// A direct SFTP server need not be a Folio agent. Some servers implement
// SSH_FXP_RENAME as a replacing POSIX rename. A prior Lstat cannot protect
// another writer against those servers. Test in this task's exclusive stage,
// never against a user-visible destination. Do not rely on advertised extensions
// alone: a server may advertise hardlink yet reject it in this directory.
var errReplacingSFTP = errors.New("目标 SFTP 服务不支持防覆盖写入，已停止发送")

func copyPublishMethod(r *storage, stage string, directory bool) (useLink bool, err error) {
	if r.session == nil {
		return false, nil
	} // Folio targets already enforce noReplace.
	makeEmpty := func(name string) error {
		if directory {
			return r.Mkdir(name, 0700)
		}
		f, e := r.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
		if e != nil {
			return e
		}
		if e = f.Close(); e != nil {
			_ = r.Remove(name)
		}
		return e
	}
	a, b := path.Join(stage, "check-"+key()), path.Join(stage, "check-"+key())
	if err = makeEmpty(a); err != nil {
		return false, err
	}
	defer r.Remove(a)
	if _, ok := r.client.HasExtension("hardlink@openssh.com"); ok && !directory {
		if err = r.client.Link(r.at(a), r.at(b)); err == nil {
			if err = r.Remove(b); err != nil {
				return false, err
			}
			return true, nil
		}
	}
	if err = makeEmpty(b); err != nil {
		return false, err
	}
	defer r.Remove(b)
	// In v3, standard RENAME must reject an existing destination. A
	// successful replacement here is an unsafe backend, even for empty dirs.
	if r.client.Rename(r.at(a), r.at(b)) == nil {
		return false, errReplacingSFTP
	}
	for _, p := range []string{a, b} {
		f, e := r.Lstat(p)
		if e != nil {
			return false, e
		}
		if f.IsDir() != directory || !directory && (!f.Mode().IsRegular() || f.Size() != 0) {
			return false, errReplacingSFTP
		}
	}
	return false, nil
}
