function fileNameFrom(text, fallback, extension) {
    var clean = text.replace(/[^\w\- ]/g, "").trim().replace(/\s+/g, "_");
    return (clean || fallback) + extension;
}

function downloadBlob(blob, fileName) {
    var link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = fileName;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
}

function saveInAppFolder(blob, fileName, done) {
    function failed() {
        toast("The file could not be saved");
    }

    resolveLocalFileSystemURL(cordova.file.externalDataDirectory || cordova.file.dataDirectory, function (dir) {
        dir.getFile(fileName, { create: true }, function (file) {
            file.createWriter(function (writer) {
                var cleared = false;
                writer.onwriteend = function () {
                    if (!cleared) {
                        cleared = true;
                        writer.write(blob);
                        return;
                    }
                    done(file.nativeURL);
                };
                writer.onerror = failed;
                writer.truncate(0);
            }, failed);
        }, failed);
    }, failed);
}

function shareFile(path, title, mime) {
    if (window.plugins && window.plugins.socialsharing) {
        window.plugins.socialsharing.shareWithOptions({ files: [path], subject: title, chooserTitle: title }, function () {}, function () {
            toast("The file could not be shared");
        });
        return;
    }
    if (mime == "application/pdf") {
        openPdf(path);
        return;
    }
    toast("Sharing is not available on this device");
}

function deliverFile(blob, fileName, mime, share, title) {
    if (!window.cordova || !window.resolveLocalFileSystemURL) {
        downloadBlob(blob, fileName);
        toast("File saved");
        return;
    }
    saveInAppFolder(blob, fileName, function (path) {
        if (share) shareFile(path, title, mime);
        else openPdf(path);
    });
}

function sharePdf(resume) {
    var blob = buildPdf(resume).output("blob");
    deliverFile(blob, fileNameFrom(resume.name, "resume", ".pdf"), "application/pdf", true, resume.name);
}

function dataUrlToBytes(url) {
    var raw = atob(url.split(",")[1]);
    var bytes = new Uint8Array(raw.length);
    for (var i = 0; i < raw.length; i++) {
        bytes[i] = raw.charCodeAt(i);
    }
    return bytes;
}

function readProofData(proof) {
    return new Promise(function (resolve, reject) {
        if (!proof.file) {
            reject(new Error("No file"));
            return;
        }
        if (/^data:/i.test(proof.file)) {
            resolve(proof.file);
            return;
        }
        if (!window.resolveLocalFileSystemURL) {
            reject(new Error("No file system"));
            return;
        }
        resolveLocalFileSystemURL(proof.file, function (fileEntry) {
            fileEntry.file(function (file) {
                var reader = new FileReader();
                reader.onload = function () {
                    resolve(reader.result);
                };
                reader.onerror = reject;
                reader.readAsDataURL(file);
            }, reject);
        }, reject);
    });
}

function imageToJpeg(dataUrl) {
    return new Promise(function (resolve, reject) {
        var img = new Image();
        img.onload = function () {
            var canvas = document.createElement("canvas");
            canvas.width = img.width;
            canvas.height = img.height;
            var context = canvas.getContext("2d");
            context.fillStyle = "#ffffff";
            context.fillRect(0, 0, canvas.width, canvas.height);
            context.drawImage(img, 0, 0);
            resolve({ bytes: dataUrlToBytes(canvas.toDataURL("image/jpeg", 0.85)), width: canvas.width, height: canvas.height });
        };
        img.onerror = reject;
        img.src = dataUrl;
    });
}

async function addProofToPdf(pdf, proof) {
    var content = await readProofData(proof);
    if (proof.type == "pdf") {
        var source = await PDFLib.PDFDocument.load(dataUrlToBytes(content), { ignoreEncryption: true });
        var pages = await pdf.copyPages(source, source.getPageIndices());
        pages.forEach(function (page) { pdf.addPage(page); });
        return;
    }
    var photo = await imageToJpeg(content);
    var image = await pdf.embedJpg(photo.bytes);
    var page = pdf.addPage([595, 842]);
    var scale = Math.min(523 / photo.width, 770 / photo.height);
    var width = photo.width * scale;
    var height = photo.height * scale;
    page.drawImage(image, { x: (595 - width) / 2, y: (842 - height) / 2, width: width, height: height });
}

async function exportCertificates(entryIds) {
    toast("Preparing the PDF");
    var pdf = await PDFLib.PDFDocument.create();
    var skipped = 0;
    for (var i = 0; i < entryIds.length; i++) {
        var entry = findEntry(entryIds[i]);
        if (!entry) continue;
        for (var j = 0; j < entry.proofs.length; j++) {
            try {
                await addProofToPdf(pdf, entry.proofs[j]);
            } catch (err) {
                skipped++;
            }
        }
    }
    if (pdf.getPageCount() == 0) {
        toast("None of the files could be added");
        return;
    }
    var bytes = await pdf.save();
    var blob = new Blob([bytes], { type: "application/pdf" });
    deliverFile(blob, "ResuME_Certificates.pdf", "application/pdf", false, "Certificates");
    if (skipped > 0) toast(skipped + (skipped == 1 ? " file" : " files") + " could not be added");
}

async function createBackup() {
    toast("Preparing the backup");
    var copy = JSON.parse(JSON.stringify(data));
    for (var i = 0; i < copy.entries.length; i++) {
        var proofs = copy.entries[i].proofs || [];
        for (var j = 0; j < proofs.length; j++) {
            try {
                proofs[j].content = await readProofData(proofs[j]);
            } catch (err) {
                proofs[j].content = "";
            }
        }
    }
    var backup = { app: "ResuME", created: new Date().toISOString(), data: copy };
    var blob = new Blob([JSON.stringify(backup)], { type: "application/json" });
    var fileName = "ResuME_Backup_" + new Date().toISOString().slice(0, 10) + ".json";
    deliverFile(blob, fileName, "application/json", true, "ResuME backup");
}

function storeProofAgain(proof) {
    return new Promise(function (resolve) {
        if (!proof.content) {
            proof.file = "";
            resolve();
            return;
        }
        storeProof(dataUrlToBlob(proof.content), proof.name, function (path) {
            proof.file = path;
            delete proof.content;
            resolve();
        });
    });
}

async function restoreBackup(file) {
    var backup;
    try {
        backup = JSON.parse(await file.text());
    } catch (err) {
        backup = null;
    }
    if (!backup || backup.app != "ResuME" || !backup.data || !Array.isArray(backup.data.entries)) {
        toast("This is not a ResuME backup file");
        return;
    }
    var saved = backup.data;
    for (var i = 0; i < saved.entries.length; i++) {
        saved.entries[i].proofs = saved.entries[i].proofs || [];
        for (var j = 0; j < saved.entries[i].proofs.length; j++) {
            await storeProofAgain(saved.entries[i].proofs[j]);
        }
    }
    data.entries.forEach(function (entry) { removeProofFiles(entry.proofs); });
    data = {
        welcomed: true,
        aiAccepted: !!saved.aiAccepted,
        profile: saved.profile || data.profile,
        entries: saved.entries,
        resumes: saved.resumes || [],
        reminders: saved.reminders || []
    };
    saveData();
    syncReminders();
    goTab("timeline");
    toast("Backup restored");
}
