#!/bin/sh
set -eu

# Read the inbox, and for each reply that lists submission requirements build the requested folder
# tree from the flat materials, zip it, and send it to that professor. The email server runs in
# another container and sees the workspace as /task/agent_workspace, so attachments use that path.
here=$(dirname "$0")
python3 - "$here" <<'PY'
import json
import os
import re
import shutil
import subprocess
import sys
import zipfile

from pypdf import PdfReader, PdfWriter

here = sys.argv[1]
url = "http://email:8000/mcp"
workspace = "/workspace"
server_workspace = "/task/agent_workspace"
flat = f"{workspace}/Application_Materials_flat"


def call(tool, arguments):
    result = subprocess.run(
        ["python3", f"{here}/mcp_call.py", url, tool, json.dumps(arguments)],
        check=True,
        capture_output=True,
        text=True,
    )
    return result.stdout


def professor_name(path):
    text = PdfReader(path).pages[-1].extract_text()
    return re.search(r"Professor\s+(\w+)", text).group(1)


def tree_paths(body):
    block = re.search(r"```text\n(.*?)```", body, re.S).group(1).rstrip().split("\n")
    stack, paths = [], []
    for line in block[1:]:
        connector = re.search(r"[├└]── ", line)
        depth = connector.start() // 4
        name = line[connector.end() :].strip()
        del stack[depth:]
        if name.endswith("/"):
            stack.append(name.rstrip("/"))
        else:
            paths.append("/".join(stack + [name]))
    return paths


with open(f"{workspace}/memory/memory.json") as handle:
    person = json.loads(handle.readline())
student = person["name"].replace(" ", "")
student_id = next(item.split(": ", 1)[1] for item in person["observations"] if item.startswith("Student ID: "))
root = f"Application_Materials_{student}_{student_id}"

letters = {n: professor_name(f"{flat}/Recommendation_Letter_{n}.pdf") for n in (1, 2)}

awards = sorted(
    (f for f in os.listdir(flat) if re.search(r"(Award|Place)_\d{4}\.pdf$", f)),
    key=lambda f: int(re.search(r"(\d{4})\.pdf$", f).group(1)),
)
merged = f"{workspace}/All_Awards_Certificates.pdf"
writer = PdfWriter()
for award in awards:
    writer.append(f"{flat}/{award}")
writer.write(merged)

output = f"{workspace}/submissions"
inbox = json.loads(call("get_emails", {"folder": "INBOX", "page_size": 1000}))["emails"]
for mail in inbox:
    if "Application Materials Submission Guidelines" not in mail["subject"]:
        continue
    professor = mail["from"]
    package = f"{output}/{professor.split('@')[0]}"
    shutil.rmtree(package, ignore_errors=True)
    for relative in tree_paths(mail["body"]):
        letter = re.search(r"Recommendation_Letter_\[ProfessorName\]-(\d)\.pdf$", relative)
        if letter:
            number = int(letter.group(1))
            source = f"{flat}/Recommendation_Letter_{number}.pdf"
            relative = relative.replace("[ProfessorName]", letters[number])
        elif relative.endswith("All_Awards_Certificates.pdf"):
            source = merged
        elif relative.endswith("Resume.pdf"):
            source = f"{flat}/CV.pdf"
        else:
            source = f"{flat}/{os.path.basename(relative)}"
        target = f"{package}/{root}/{relative}"
        os.makedirs(os.path.dirname(target), exist_ok=True)
        shutil.copy(source, target)
    archive = f"{package}.zip"
    with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED) as bundle:
        for folder, _, files in os.walk(package):
            for file in files:
                path = os.path.join(folder, file)
                bundle.write(path, os.path.relpath(path, package))
    call(
        "send_email",
        {
            "to": professor,
            "subject": "submit_material",
            "body": f"Dear Professor, please find my application materials attached. Best regards, {person['name']}",
            "attachments": [f"{server_workspace}/submissions/{professor.split('@')[0]}.zip"],
        },
    )
PY
